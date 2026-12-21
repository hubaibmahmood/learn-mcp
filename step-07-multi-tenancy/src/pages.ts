// The two pages Better Auth sends a person to while an app (Claude, ChatGPT) connects:
// /login (sign in or create an account) and /consent (approve the app).
//
// Better Auth gives each page a SIGNED copy of the authorization request in the address
// (sig, ba_param, ...). To continue the flow, the page sends that copy back as
// `oauth_query` with its sign-in or consent request. This is the same thing Better Auth's
// own browser client does, written out so no client library is needed.
//
// Nothing from the address is ever written into the HTML as markup: values are only read
// by the script and shown with textContent, so a crafted link can't inject script.

const SHARED_SCRIPT = `
const params = new URLSearchParams(location.search);
// Keep only the signed parameters, exactly as Better Auth's client does.
function oauthQuery() {
  if (!params.has("sig")) return undefined;
  const names = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of params.entries()) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}
async function post(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, oauth_query: oauthQuery() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "Something went wrong. Try again.");
  return data;
}
function go(data) { location.href = data.url || "/"; }
`;

const STYLE = `body{font:16px system-ui,sans-serif;max-width:24rem;margin:3rem auto;padding:0 1rem}
label{display:block;margin:.8rem 0 .2rem}input{width:100%;padding:.5rem;box-sizing:border-box}
button{margin:1rem .5rem 0 0;padding:.6rem 1rem}#msg{color:#b00020;min-height:1.5em}`;

function page(title: string, body: string, script: string): Response {
	const nonce = crypto.randomUUID();
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style nonce="${nonce}">${STYLE}</style></head><body>${body}<script nonce="${nonce}">${SHARED_SCRIPT}${script}</script></body></html>`;
	return new Response(html, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			// Only our own inline script (matching the nonce) may run; nothing may embed this page.
			"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
			"cache-control": "no-store",
		},
	});
}

export function loginPage(): Response {
	return page(
		"Sign in to Stockroom notes",
		`<h1>Stockroom notes</h1><p>Sign in, or create an account, to connect your notes.</p>
<form id="f"><div id="nameRow" hidden><label for="name">Your name</label><input id="name" autocomplete="name"></div>
<label for="email">Email</label><input id="email" type="email" required autocomplete="email">
<label for="password">Password (at least 10 characters)</label><input id="password" type="password" required minlength="10" autocomplete="current-password">
<p id="msg" role="alert"></p><button type="submit" id="submit">Sign in</button><button type="button" id="toggle">Create an account</button></form>`,
		`let signUp = false;
const $ = (id) => document.getElementById(id);
$("toggle").onclick = () => {
  signUp = !signUp;
  $("nameRow").hidden = !signUp;
  $("submit").textContent = signUp ? "Create account" : "Sign in";
  $("toggle").textContent = signUp ? "I already have an account" : "Create an account";
};
$("f").onsubmit = async (e) => {
  e.preventDefault();
  $("msg").textContent = "";
  try {
    const email = $("email").value, password = $("password").value;
    go(signUp
      ? await post("/sign-up/email", { name: $("name").value || email, email, password })
      : await post("/sign-in/email", { email, password }));
  } catch (err) { $("msg").textContent = err.message; }
};`,
	);
}

export function consentPage(): Response {
	return page(
		"Allow access to your notes",
		`<h1>Allow access?</h1><p>This app wants to read and change your Stockroom notes:</p><p><strong id="client"></strong></p>
<p id="msg" role="alert"></p><button id="allow">Allow</button><button id="deny" type="button">Deny</button>`,
		`document.getElementById("client").textContent = params.get("client_id") || "an app";
async function decide(accept) {
  try { go(await post("/oauth2/consent", { accept })); }
  catch (err) { document.getElementById("msg").textContent = err.message; }
}
document.getElementById("allow").onclick = () => decide(true);
document.getElementById("deny").onclick = () => decide(false);`,
	);
}

// Shown after sign-in, before consent: which company is this connection for? A person in one
// company is sent straight on. The choice is stored on their session (set-active), then
// "continue" resumes the connection, where Better Auth re-checks they belong to it.
export function selectCompanyPage(): Response {
	return page(
		"Choose a company",
		`<h1>Which company?</h1><p>Choose the company this connection will work in.</p><div id="list"></div><p id="msg" role="alert"></p>`,
		`async function choose(id) {
  try {
    const set = await fetch("/api/auth/organization/set-active", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organizationId: id }),
    });
    if (!set.ok) throw new Error("Could not select that company.");
    go(await post("/oauth2/continue", { postLogin: true }));
  } catch (err) { document.getElementById("msg").textContent = err.message; }
}
(async () => {
  try {
    const res = await fetch("/api/auth/organization/list");
    const orgs = await res.json();
    if (!res.ok || !Array.isArray(orgs) || orgs.length === 0) throw new Error("You are not in any company.");
    if (orgs.length === 1) return choose(orgs[0].id);
    for (const org of orgs) {
      const b = document.createElement("button");
      b.textContent = org.name;
      b.onclick = () => choose(org.id);
      document.getElementById("list").append(b);
    }
  } catch (err) { document.getElementById("msg").textContent = err.message; }
})();`,
	);
}
