const app = document.querySelector("#app");
const topnav = document.querySelector(".topnav");
let principal;

function esc(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });

  if (response.status === 204) return null;
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(body?.error || response.statusText || "Request failed", response.status);
  return body;
}

function signIn(returnTo = location.href) {
  location.assign("https://auth.inds.space/sign-in?returnTo=" + encodeURIComponent(returnTo));
}

async function loadPrincipal(force = false) {
  if (!force && principal !== undefined) return principal;
  const response = await fetch("/api/auth/me", { headers: { accept: "application/json" } });
  if (!response.ok) principal = null;
  else principal = (await response.json()).principal;
  renderNav();
  return principal;
}

function renderNav() {
  if (!topnav) return;
  topnav.innerHTML = principal ? `
    <a data-nav href="/">Repositories</a>
    <a data-nav href="/tokens">Tokens</a>
    <a href="https://myaccount.inds.space/">${esc(principal.username || principal.name)}</a>
    <a data-nav href="/new" class="button compact">New</a>
  ` : `
    <a data-nav href="/">Repositories</a>
    <button id="sign-in" class="button compact">Sign in</button>
  `;
  document.querySelector("#sign-in")?.addEventListener("click", () => signIn());
}

function navigate(path) {
  history.pushState({}, "", path);
  render();
}

document.addEventListener("click", event => {
  const link = event.target.closest("a[data-nav]");
  if (!link) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin) return;
  event.preventDefault();
  navigate(url.pathname);
});

addEventListener("popstate", render);

function repoTabs(owner, name, active) {
  const base = `/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const tabs = [
    ["code", "Code", base],
    ["issues", "Issues", `${base}/issues`],
    ["pulls", "Pull requests", `${base}/pulls`],
    ["discussions", "Discussions", `${base}/discussions`],
    ["wiki", "Wiki", `${base}/wiki`],
    ["ci", "CI", `${base}/ci`],
    ["settings", "Settings", `${base}/settings`]
  ];
  return `<nav class="tabs">${tabs.map(([id, label, href]) =>
    `<a data-nav class="tab ${active === id ? "active" : ""}" href="${href}">${label}</a>`
  ).join("")}</nav>`;
}

async function home() {
  const data = await api("/api/repos");
  app.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Repositories</h1>
        <p class="subtle">Git hosting without the dashboard landfill.</p>
      </div>
      ${principal
        ? '<a data-nav class="button primary" href="/new">New repository</a>'
        : '<button id="home-sign-in" class="button primary">Sign in to create</button>'}
    </div>
    ${data.repositories.length ? `
      <div class="list">
        ${data.repositories.map(repo => `
          <div class="repo-row">
            <div>
              <a data-nav class="repo-name" href="/${encodeURIComponent(repo.owner_slug)}/${encodeURIComponent(repo.name)}">
                ${esc(repo.owner_slug)}/${esc(repo.name)}
              </a>
              <div class="repo-description">${esc(repo.description || "No description")}</div>
            </div>
            <div class="repo-meta">
              <span class="badge">${esc(repo.visibility)}</span>
              <span>${esc(repo.ci_runner)}</span>
            </div>
          </div>
        `).join("")}
      </div>
    ` : `
      <section class="empty-state">
        <h2>No repositories</h2>
        <p>${principal ? "Create the first one." : "No public repositories yet."}</p>
      </section>
    `}
  `;
  document.querySelector("#home-sign-in")?.addEventListener("click", () => signIn(location.origin + "/new"));
}

async function newRepo() {
  const me = await loadPrincipal();
  if (!me) {
    signIn();
    return;
  }

  const owners = [];
  if (me.username) owners.push({ type: "user", slug: me.username, label: me.username });
  for (const org of me.organizations || []) {
    const roles = String(org.role || "").split(",").map(role => role.trim());
    if (roles.includes("owner") || roles.includes("admin")) {
      owners.push({ type: "org", slug: org.slug, label: org.slug + " (organization)" });
    }
  }

  if (!owners.length) {
    app.innerHTML = `
      <section class="empty-state">
        <h2>No repository owner available</h2>
        <p>Add a username to your IND's Space account or become an organization owner/admin.</p>
      </section>
    `;
    return;
  }

  app.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Create repository</h1>
        <p class="subtle">Four choices. Somehow GitHub needs an entire novella for this.</p>
      </div>
    </div>
    <form class="form" id="new-repo-form">
      <div class="field">
        <label for="owner">Owner</label>
        <select id="owner" name="owner">
          ${owners.map(owner => `<option value="${esc(owner.type)}:${esc(owner.slug)}">${esc(owner.label)}</option>`).join("")}
        </select>
      </div>
      <div class="field">
        <label for="name">Repository name</label>
        <input id="name" name="name" required placeholder="my-project" autocomplete="off" />
      </div>
      <div class="field">
        <label for="description">Description</label>
        <input id="description" name="description" placeholder="Optional" />
      </div>
      <div class="field">
        <label for="visibility">Visibility</label>
        <select id="visibility" name="visibility">
          <option value="private">Private</option>
          <option value="public">Public</option>
        </select>
      </div>
      <div class="field">
        <label for="runner">Default CI runner</label>
        <select id="runner" name="runner">
          <option value="sandbox">Sandbox</option>
          <option value="container">Container</option>
        </select>
      </div>
      <button class="button primary" type="submit">Create repository</button>
      <p class="help" id="form-error"></p>
    </form>
  `;

  document.querySelector("#new-repo-form").addEventListener("submit", async event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const error = document.querySelector("#form-error");
    error.textContent = "";
    const [ownerType, owner] = String(form.get("owner")).split(":", 2);
    try {
      const result = await api("/api/repos", {
        method: "POST",
        body: JSON.stringify({
          ownerType,
          owner,
          name: form.get("name"),
          description: form.get("description"),
          visibility: form.get("visibility"),
          ciRunner: form.get("runner")
        })
      });
      navigate(`/${result.repository.owner_slug}/${result.repository.name}`);
    } catch (e) {
      if (e.status === 401) return signIn();
      error.textContent = e.message;
    }
  });
}

async function tokensPage() {
  const me = await loadPrincipal();
  if (!me) {
    signIn();
    return;
  }

  const data = await api("/api/auth/git-keys");
  app.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Git access tokens</h1>
        <p class="subtle">Use these as your HTTPS Git password. Tokens are issued by auth.inds.space, not stored by the forge.</p>
      </div>
    </div>

    <section class="panel" style="margin-bottom:20px">
      <div class="panel-head"><strong>New token</strong></div>
      <div class="panel-body">
        <form id="token-form" class="form">
          <div class="field">
            <label for="token-name">Name</label>
            <input id="token-name" name="name" value="Git on my device" maxlength="80" required />
          </div>
          <div class="field">
            <label for="token-expiry">Expires</label>
            <select id="token-expiry" name="expiresIn">
              <option value="2592000">30 days</option>
              <option value="7776000" selected>90 days</option>
              <option value="31536000">1 year</option>
            </select>
          </div>
          <button class="button primary" type="submit">Create token</button>
          <div class="help" id="token-error"></div>
        </form>
        <div id="created-token"></div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><strong>Active tokens</strong></div>
      <div id="token-list">
        ${data.keys.length ? data.keys.map(key => `
          <div class="repo-row">
            <div>
              <strong>${esc(key.name || "Git access token")}</strong>
              <div class="repo-description">
                ${esc(key.start || "token")}… · created ${esc(new Date(key.createdAt).toLocaleDateString())}
                ${key.expiresAt ? " · expires " + esc(new Date(key.expiresAt).toLocaleDateString()) : ""}
              </div>
            </div>
            <button class="button compact revoke-token" data-id="${esc(key.id)}">Revoke</button>
          </div>
        `).join("") : '<div class="panel-body muted">No Git tokens.</div>'}
      </div>
    </section>

    <section style="margin-top:20px">
      <h2>Use it</h2>
      <div class="code-block">git clone https://${esc(me.username || "USERNAME")}@git.inds.space/OWNER/REPO.git</div>
      <p class="help">When Git asks for a password, paste the token. The username is only for the Git credential prompt; Auth validates the token.</p>
    </section>
  `;

  document.querySelector("#token-form").addEventListener("submit", async event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const error = document.querySelector("#token-error");
    const created = document.querySelector("#created-token");
    error.textContent = "";
    try {
      const result = await api("/api/auth/git-keys", {
        method: "POST",
        body: JSON.stringify({
          name: form.get("name"),
          expiresIn: Number(form.get("expiresIn"))
        })
      });
      created.innerHTML = `
        <div style="margin-top:18px">
          <strong>Copy this token now. It will not be shown again.</strong>
          <div class="clone" style="margin-top:8px">
            <input id="new-token-value" readonly value="${esc(result.key)}" />
            <button id="copy-token" class="button" type="button">Copy</button>
          </div>
        </div>
      `;
      document.querySelector("#copy-token").addEventListener("click", async () => {
        await navigator.clipboard.writeText(result.key);
        document.querySelector("#copy-token").textContent = "Copied";
      });
    } catch (e) {
      error.textContent = e.message;
    }
  });

  for (const button of document.querySelectorAll(".revoke-token")) {
    button.addEventListener("click", async () => {
      if (!confirm("Revoke this Git token?")) return;
      await api("/api/auth/git-keys/" + encodeURIComponent(button.dataset.id), { method: "DELETE" });
      await tokensPage();
    });
  }
}

async function repoPage(owner, name, section = "code") {
  const data = await api(`/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`);
  const repo = data.repository;
  const cloneUrl = `${location.origin}/${repo.owner_slug}/${repo.name}.git`;

  let content = "";
  if (section === "code") {
    content = `
      <div class="repo-grid">
        <section class="panel">
          <div class="panel-head">
            <strong>${esc(repo.default_branch)}</strong>
            <span class="muted">Artifacts-backed</span>
          </div>
          <div class="panel-body">
            <div class="empty-state">
              <h2>Repository browser</h2>
              <p>The Git transport works first. File browsing lands next.</p>
            </div>
          </div>
        </section>
        <aside class="panel">
          <div class="panel-head"><strong>About</strong></div>
          <div class="panel-body">
            <p>${esc(repo.description || "No description")}</p>
            <div class="kv">
              <div class="kv-row"><span>Visibility</span><strong>${esc(repo.visibility)}</strong></div>
              <div class="kv-row"><span>CI</span><strong>${esc(repo.ci_runner)}</strong></div>
              <div class="kv-row"><span>Branch</span><strong>${esc(repo.default_branch)}</strong></div>
            </div>
          </div>
        </aside>
      </div>
      <section style="margin-top:20px">
        <h2>Clone</h2>
        <div class="clone">
          <input id="clone-url" readonly value="${esc(cloneUrl)}" />
          <button id="copy-clone" class="button">Copy</button>
        </div>
        ${principal ? '<p class="help">Private repositories use a Git access token as the HTTPS password.</p>' : ""}
      </section>
    `;
  } else if (section === "settings") {
    content = `
      <section class="panel">
        <div class="panel-head"><strong>Repository settings</strong></div>
        <div class="panel-body">
          <div class="field">
            <label for="runner-setting">CI runner</label>
            <select id="runner-setting">
              <option value="sandbox" ${repo.ci_runner === "sandbox" ? "selected" : ""}>Sandbox</option>
              <option value="container" ${repo.ci_runner === "container" ? "selected" : ""}>Container</option>
            </select>
          </div>
          <button id="save-runner" class="button">Save runner</button>
          <div class="help" id="settings-message"></div>
        </div>
      </section>
    `;
  } else {
    const labels = {
      issues: ["Issues", "Track bugs and tasks without turning this into Jira."],
      pulls: ["Pull requests", "Review and merge branch changes."],
      discussions: ["Discussions", "Longer conversations that do not belong in issues."],
      wiki: ["Wiki", "Simple repository documentation."],
      ci: ["CI", "Builds and checks from Sandbox or Container runners."]
    };
    const [title, subtitle] = labels[section] || ["Not found", ""];
    content = `
      <section class="empty-state">
        <h2>${title}</h2>
        <p>${subtitle}</p>
      </section>
    `;
  }

  app.innerHTML = `
    <div class="repo-head">
      <div>
        <h1><span class="owner">${esc(repo.owner_slug)} /</span> ${esc(repo.name)}</h1>
        <span class="badge">${esc(repo.visibility)}</span>
      </div>
    </div>
    ${repoTabs(owner, name, section)}
    ${content}
  `;

  document.querySelector("#copy-clone")?.addEventListener("click", async () => {
    await navigator.clipboard.writeText(cloneUrl);
    const button = document.querySelector("#copy-clone");
    button.textContent = "Copied";
    setTimeout(() => button.textContent = "Copy", 1200);
  });

  document.querySelector("#save-runner")?.addEventListener("click", async () => {
    const runner = document.querySelector("#runner-setting").value;
    const message = document.querySelector("#settings-message");
    try {
      await api(`/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/settings/runner`, {
        method: "PUT",
        body: JSON.stringify({ runner })
      });
      message.textContent = "Saved.";
    } catch (e) {
      if (e.status === 401) return signIn();
      message.textContent = e.message;
    }
  });
}

async function render() {
  app.innerHTML = '<div class="loading">Loading…</div>';
  const parts = location.pathname.split("/").filter(Boolean);

  try {
    await loadPrincipal();

    if (parts.length === 0) return home();
    if (parts.length === 1 && parts[0] === "new") return newRepo();
    if (parts.length === 1 && parts[0] === "tokens") return tokensPage();

    if (parts.length >= 2) {
      const [owner, name, sub] = parts;
      const section = {
        issues: "issues",
        pulls: "pulls",
        discussions: "discussions",
        wiki: "wiki",
        ci: "ci",
        settings: "settings"
      }[sub] || "code";
      return repoPage(owner, name, section);
    }

    app.innerHTML = '<section class="empty-state"><h2>404</h2><p>Nothing here.</p></section>';
  } catch (error) {
    if (error.status === 401) {
      app.innerHTML = `
        <section class="empty-state">
          <h2>Sign in required</h2>
          <p>This repository is private or the action needs your IND's Space account.</p>
          <button id="error-sign-in" class="button primary">Sign in</button>
        </section>
      `;
      document.querySelector("#error-sign-in")?.addEventListener("click", () => signIn());
      return;
    }

    app.innerHTML = `
      <section class="empty-state">
        <h2>Could not load</h2>
        <p>${esc(error.message)}</p>
      </section>
    `;
  }
}

render();
