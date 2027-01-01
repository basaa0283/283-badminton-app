// GitHub Actions のジョブ実行中だけ、ランナーの IP を Azure SQL のファイアウォールで許可する。
//
//   node scripts/ci/sql-firewall.mjs open   … 現在の IP を許可するルールを追加
//   node scripts/ci/sql-firewall.mjs close  … open で追加したルールを削除
//
// GitHub のランナーは Azure 以外 (AWS など) でも動くため、
// 「Azure サービスからの接続を許可」だけでは DB に接続できないことがある。
// 認証は GitHub の OIDC トークン → Azure のマネージド ID (シークレット不要)。
// Playwright のコンテナ内でも動くよう、az CLI を使わず Node 標準の fetch だけで書いている。
//
// 必要な環境変数:
//   AZURE_CLIENT_ID / AZURE_TENANT_ID / AZURE_SUBSCRIPTION_ID
//   SQL_RESOURCE_GROUP / SQL_SERVER_NAME
//   (ジョブに permissions: id-token: write が必要)
import { appendFileSync } from "node:fs";

const RULE_PREFIX = "gha-";
// close が走らずに残ったルール (ジョブのキャンセル等) は、次回の open で掃除する
const STALE_MS = 3 * 60 * 60 * 1000;
const API_VERSION = "2021-11-01";

const mode = process.argv[2];
if (mode !== "open" && mode !== "close") {
  console.error("usage: sql-firewall.mjs open|close");
  process.exit(1);
}

function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`環境変数 ${name} が未設定です`);
  return v;
}

async function getAzureToken() {
  const idRes = await fetch(
    `${env("ACTIONS_ID_TOKEN_REQUEST_URL")}&audience=api://AzureADTokenExchange`,
    { headers: { Authorization: `bearer ${env("ACTIONS_ID_TOKEN_REQUEST_TOKEN")}` } },
  );
  if (!idRes.ok) throw new Error(`GitHub OIDC トークンの取得に失敗: ${idRes.status}`);
  const { value: assertion } = await idRes.json();

  const tokenRes = await fetch(
    `https://login.microsoftonline.com/${env("AZURE_TENANT_ID")}/oauth2/v2.0/token`,
    {
      method: "POST",
      body: new URLSearchParams({
        client_id: env("AZURE_CLIENT_ID"),
        scope: "https://management.azure.com/.default",
        grant_type: "client_credentials",
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
      }),
    },
  );
  if (!tokenRes.ok) {
    throw new Error(`Azure トークンの取得に失敗: ${tokenRes.status} ${await tokenRes.text()}`);
  }
  return (await tokenRes.json()).access_token;
}

function rulesUrl(ruleName) {
  const base =
    `https://management.azure.com/subscriptions/${env("AZURE_SUBSCRIPTION_ID")}` +
    `/resourceGroups/${env("SQL_RESOURCE_GROUP")}` +
    `/providers/Microsoft.Sql/servers/${env("SQL_SERVER_NAME")}/firewallRules`;
  return `${base}${ruleName ? `/${ruleName}` : ""}?api-version=${API_VERSION}`;
}

async function deleteRule(token, name) {
  const res = await fetch(rulesUrl(name), {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`ルール ${name} の削除に失敗: ${res.status} ${await res.text()}`);
  }
}

async function open(token) {
  // 古い残骸ルールの掃除 (名前に作成時刻を入れている)
  const listRes = await fetch(rulesUrl(), { headers: { Authorization: `Bearer ${token}` } });
  if (listRes.ok) {
    const { value = [] } = await listRes.json();
    for (const rule of value) {
      const created = Number(rule.name.split("-")[1]);
      if (rule.name.startsWith(RULE_PREFIX) && created && Date.now() - created > STALE_MS) {
        await deleteRule(token, rule.name);
        console.log(`古いルールを削除: ${rule.name}`);
      }
    }
  }

  const ipRes = await fetch("https://api.ipify.org");
  if (!ipRes.ok) throw new Error(`IP アドレスの取得に失敗: ${ipRes.status}`);
  const ip = (await ipRes.text()).trim();

  const name = `${RULE_PREFIX}${Date.now()}-${process.env.GITHUB_JOB ?? "job"}`;
  const res = await fetch(rulesUrl(name), {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ properties: { startIpAddress: ip, endIpAddress: ip } }),
  });
  if (!res.ok) throw new Error(`ルールの追加に失敗: ${res.status} ${await res.text()}`);

  // close ステップにルール名を渡す
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `SQL_FIREWALL_RULE=${name}\n`);
  console.log(`ファイアウォールで許可しました: ${name}`);

  // 反映に少し時間がかかることがあるので待つ
  await new Promise((r) => setTimeout(r, 30_000));
}

async function close(token) {
  const name = process.env.SQL_FIREWALL_RULE;
  if (!name) {
    console.log("追加したルールが無いので何もしません");
    return;
  }
  await deleteRule(token, name);
  console.log(`ファイアウォールのルールを削除しました: ${name}`);
}

const token = await getAzureToken();
await (mode === "open" ? open(token) : close(token));
