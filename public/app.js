const app = document.querySelector("#app");

function esc(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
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
  if (!response.ok) throw new Error(body?.error || response.statusText || "Request failed");
  return body;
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
        <p class="subtle">Your Git repos. Nothing else screaming for attention.</p>
      </div>
      <a data-nav class="button primary" href="/new">New repository</a>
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
        <p>Create the first one. The database is tragically empty.</p>
        <a data-nav class="button primary" href="/new">New repository</a>
      </section>
    `}
  `;
}

function newRepo() {
  app.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Create repository</h1>
        <p class="subtle">Minimal defaults. You can ruin it with complexity later.</p>
      </div>
    </div>
    <form class="form" id="new-repo-form">
      <div class="field">
        <label for="owner">Owner</label>
        <input id="owner" name="owner" placeholder="IND" autocomplete="off" />
        <div class="help">Leave blank to use your account username.</div>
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
        <div class="help">Sandbox is the default. Repositories can change this later.</div>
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
    try {
      const result = await api("/api/repos", {
        method: "POST",
        body: JSON.stringify({
          owner: form.get("owner") || undefined,
          name: form.get("name"),
          description: form.get("description"),
          visibility: form.get("visibility"),
          ciRunner: form.get("runner")
        })
      });
      navigate(`/${result.repository.owner_slug}/${result.repository.name}`);
    } catch (e) {
      error.textContent = e.message;
    }
  });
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
      message.textContent = e.message;
    }
  });
}

async function render() {
  app.innerHTML = '<div class="loading">Loading…</div>';
  const parts = location.pathname.split("/").filter(Boolean);

  try {
    if (parts.length === 0) return home();
    if (parts.length === 1 && parts[0] === "new") return newRepo();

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
    app.innerHTML = `
      <section class="empty-state">
        <h2>Could not load</h2>
        <p>${esc(error.message)}</p>
      </section>
    `;
  }
}

render();
