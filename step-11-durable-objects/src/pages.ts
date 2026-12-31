import { getAdapter, getAuth } from "./auth-instance";
import { acceptInvitationFor } from "./invitations";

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
button{margin:1rem .5rem 0 0;padding:.6rem 1rem}#msg{color:#b00020;min-height:1.5em}button:disabled{opacity:.5;cursor:wait}`;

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
  $("submit").disabled = $("toggle").disabled = true;
  $("msg").style.color = "#1a1a1a"; $("msg").textContent = signUp ? "Creating your account..." : "Signing you in...";
  try {
    const email = $("email").value, password = $("password").value;
    go(signUp
      ? await post("/sign-up/email", { name: $("name").value || email, email, password })
      : await post("/sign-in/email", { email, password }));
  } catch (err) { $("submit").disabled = $("toggle").disabled = false; $("msg").style.color = ""; $("msg").textContent = err.message; }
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
  const msg = document.getElementById("msg");
  document.getElementById("allow").disabled = document.getElementById("deny").disabled = true;
  msg.style.color = "#1a1a1a"; msg.textContent = accept ? "Connecting..." : "Cancelling...";
  try { go(await post("/oauth2/consent", { accept })); }
  catch (err) { document.getElementById("allow").disabled = document.getElementById("deny").disabled = false; msg.style.color = ""; msg.textContent = err.message; }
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
		`// A click takes a few seconds to come back (two requests, then a redirect), so show at once that it was taken.
function busy(on, message) {
  for (const b of document.querySelectorAll("button")) b.disabled = on;
  const m = document.getElementById("msg");
  m.style.color = on ? "#1a1a1a" : "";
  m.textContent = message || "";
}
async function choose(id, name) {
  busy(true, "Connecting to " + (name || "your company") + "...");
  try {
    const set = await fetch("/api/auth/organization/set-active", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organizationId: id }),
    });
    if (!set.ok) throw new Error("Could not select that company.");
    go(await post("/oauth2/continue", { postLogin: true }));
  } catch (err) { busy(false, err.message); }
}
(async () => {
  try {
    const res = await fetch("/api/auth/organization/list");
    const orgs = await res.json();
    if (!res.ok || !Array.isArray(orgs) || orgs.length === 0) throw new Error("You are not in any company.");
    if (orgs.length === 1) return choose(orgs[0].id, orgs[0].name);
    // Two companies can share a name (older sign-ups all got "Personal company"), so add the end of the id when they do.
    const counts = {};
    for (const org of orgs) counts[org.name] = (counts[org.name] || 0) + 1;
    for (const org of orgs) {
      const b = document.createElement("button");
      b.textContent = counts[org.name] > 1 ? org.name + " (" + org.id.slice(-4) + ")" : org.name;
      b.onclick = () => choose(org.id, b.textContent);
      document.getElementById("list").append(b);
    }
  } catch (err) { document.getElementById("msg").textContent = err.message; }
})();`,
	);
}

// Where an invited person lands from the link an admin gave them. They sign in (or create an account) with the invited
// email, then press Join. The server checks the match: see src/invitations.ts and TENANCY.md.
export function acceptInvitationPage(): Response {
	return page(
		"Join a company",
		`<h1>Join a company</h1><p id="status">Checking your sign-in...</p>
<form id="f" hidden><div id="nameRow" hidden><label for="name">Your name</label><input id="name" autocomplete="name"></div>
<label for="email">Email (the address you were invited with)</label><input id="email" type="email" required autocomplete="email">
<label for="password">Password (at least 10 characters)</label><input id="password" type="password" required minlength="10" autocomplete="current-password">
<button type="submit" id="submit">Sign in</button><button type="button" id="toggle">Create an account</button></form>
<div id="join" hidden><button id="joinButton">Join the company</button></div><p id="msg" role="alert"></p>`,
		`const invitationId = new URLSearchParams(location.search).get("id") || "";
const $ = (id) => document.getElementById(id);
let signUp = false;
async function api(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "Something went wrong. Try again.");
  return data;
}
async function show() {
  const res = await fetch("/api/auth/get-session");
  const session = res.ok ? await res.json().catch(() => null) : null;
  $("f").hidden = !!session; $("join").hidden = !session;
  $("status").textContent = session ? "Signed in as " + session.user.email + "." : "Sign in with the email address you were invited with.";
}
$("toggle").onclick = () => { signUp = !signUp; $("nameRow").hidden = !signUp; $("submit").textContent = signUp ? "Create account" : "Sign in"; $("toggle").textContent = signUp ? "I already have an account" : "Create an account"; };
$("f").onsubmit = async (e) => {
  e.preventDefault(); $("msg").textContent = "";
  try {
    const email = $("email").value, password = $("password").value;
    await api(signUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", signUp ? { name: $("name").value || email, email, password } : { email, password });
    await show();
  } catch (err) { $("msg").textContent = err.message; }
};
$("joinButton").onclick = async () => {
  $("msg").textContent = "";
  try { const data = await api("/accept-invitation", { invitationId }); $("join").hidden = true; $("status").textContent = "You joined " + data.company + " as " + data.role + ". Reconnect your app and choose it."; }
  catch (err) { $("msg").textContent = err.message; }
};
show();`,
	);
}

// The Join button's request. It needs a signed-in session (cookie), a JSON body from our own page (same origin), and an
// invitation for the signed-in person's own email. Nothing else decides who joins which company.
export async function acceptInvitation(request: Request, baseUrl: string): Promise<Response> {
	const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
	if (request.headers.get("origin") !== new URL(baseUrl).origin) return json(403, { message: "That request did not come from this server's own page." });
	const session = await getAuth().api.getSession({ headers: request.headers });
	if (!session) return json(401, { message: "Sign in first, with the email address you were invited with." });
	const body = (await request.json().catch(() => null)) as { invitationId?: unknown } | null;
	if (typeof body?.invitationId !== "string") return json(400, { message: "That invitation link is not valid." });
	const result = await acceptInvitationFor(await getAdapter(), { id: session.user.id, email: session.user.email }, body.invitationId);
	return result.ok ? json(200, { company: result.company, role: result.role }) : json(result.status, { message: result.message });
}
