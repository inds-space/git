// Page chrome: header with search and account menu, footer.

import { useEffect, useRef, useState } from "preact/hooks";
import { navigate, useLocation } from "../lib/router";
import { signIn, signOut, useSession } from "../lib/session";
import { Avatar, Button, MenuItem, Popover } from "./core";
import { Icon } from "./icons";

function repoFromPath(path: string): { owner: string; name: string } | null {
  const [owner, name] = path.split("/").filter(Boolean);
  if (!owner || !name || ["new", "search", "settings", "explore"].includes(owner)) return null;
  return { owner: decodeURIComponent(owner), name: decodeURIComponent(name) };
}

function HeaderSearch() {
  const location = useLocation();
  const repo = repoFromPath(location.path);
  const [value, setValue] = useState(location.path === "/search" ? location.query.get("q") ?? "" : "");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (event.key !== "/" || event.metaKey || event.ctrlKey) return;
      if (target.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      input.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <form
      class="header-search"
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        const q = value.trim();
        if (!q) return;
        input.current?.blur();
        if (repo) navigate(`/${repo.owner}/${repo.name}/search?q=${encodeURIComponent(q)}`);
        else navigate(`/search?q=${encodeURIComponent(q)}`);
      }}
    >
      <Icon name="search" />
      <input
        ref={input}
        class="input"
        type="search"
        value={value}
        onInput={(event) => setValue(event.currentTarget.value)}
        placeholder={repo ? `Search ${repo.name}` : "Search code and repositories"}
        aria-label="Search"
      />
      <kbd>/</kbd>
    </form>
  );
}

function UserMenu() {
  const session = useSession();
  if (session.status === "loading") return <span class="avatar" style={{ width: "28px", height: "28px", background: "var(--surface-2)" }} />;
  if (session.status === "anonymous") {
    return (
      <>
        <Button variant="ghost" onClick={() => signIn()}>Sign in</Button>
        <Button variant="primary" onClick={() => signIn()}>Get started</Button>
      </>
    );
  }
  const me = session.me;
  const handle = me.username ?? me.name;
  return (
    <>
      <Popover
        align="right"
        trigger={({ toggle, open }) => (
          <Button variant="ghost" size="sm" aria-label="Create new" aria-expanded={open} onClick={toggle}>
            <Icon name="plus" />
            <Icon name="chevronDown" size={12} />
          </Button>
        )}
      >
        {(close) => (
          <div onClick={close}>
            <MenuItem icon="repo" href="/new">New repository</MenuItem>
            <MenuItem icon="download" href="/new/import">Import repository</MenuItem>
            <div class="menu-sep" />
            <MenuItem icon="key" href="/settings/tokens">New Git token</MenuItem>
          </div>
        )}
      </Popover>
      <Popover
        align="right"
        trigger={({ toggle, open }) => (
          <button type="button" class="avatar-button" aria-label="Account menu" aria-expanded={open} onClick={toggle}>
            <Avatar name={handle} src={me.image} size={28} />
            <Icon name="chevronDown" size={12} />
          </button>
        )}
      >
        {(close) => (
          <div onClick={close} style={{ minWidth: "240px" }}>
            <div class="menu-head">
              Signed in as
              <strong>{handle}</strong>
            </div>
            <div class="menu-sep" />
            {me.username && <MenuItem icon="user" href={`/${me.username}`}>Your profile</MenuItem>}
            {me.username && <MenuItem icon="repo" href={`/${me.username}?tab=repositories`}>Your repositories</MenuItem>}
            {me.username && <MenuItem icon="star" href={`/${me.username}?tab=stars`}>Your stars</MenuItem>}
            {me.organizations.map((org) => <MenuItem key={org.id} icon="users" href={`/${org.slug}`}>{org.name}</MenuItem>)}
            <div class="menu-sep" />
            <MenuItem icon="key" href="/settings/tokens">Git tokens</MenuItem>
            <MenuItem icon="bot" href="/settings/agents">Agents and webhooks</MenuItem>
            <MenuItem icon="plug" href="/settings/mcp">Connect an agent (MCP)</MenuItem>
            <MenuItem icon="settings" href="https://internetfirewall.cloudflareaccess.com/" native>Cloudflare Access account</MenuItem>
            <div class="menu-sep" />
            <MenuItem icon="logOut" onClick={() => void signOut()}>Sign out</MenuItem>
          </div>
        )}
      </Popover>
    </>
  );
}

export function Header() {
  return (
    <header class="header">
      <div class="container header-inner">
        <a class="brand" href="/" aria-label="IND's Space Git home">
          <span class="mark">git</span>
          <span class="brand-name">
            Git <span class="muted">IND's Space</span>
          </span>
        </a>
        <nav class="header-nav">
          <a href="/explore">Explore</a>
          <a href="/docs/agents">Agents</a>
        </nav>
        <HeaderSearch />
        <div class="header-actions">
          <UserMenu />
        </div>
      </div>
    </header>
  );
}

export function Footer() {
  return (
    <footer class="footer">
      <div class="container">
        <span>IND's Space Git — Git hosting on Cloudflare for people and agents.</span>
        <nav>
          <a href="/docs/agents">Agents</a>
          <a href="/settings/mcp">MCP</a>
          <a href="/llms.txt">llms.txt</a>
          <a href="https://github.com/inds-space/git" target="_blank" rel="noopener">Source (MIT)</a>
          <a href="https://internetfirewall.cloudflareaccess.com/" target="_blank" rel="noopener">IND's Space</a>
        </nav>
      </div>
    </footer>
  );
}
