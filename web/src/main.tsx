import { render } from "preact";
import { lazy, Suspense } from "preact/compat";
import { match, startRouter, useLocation } from "./lib/router";
import { loadSession } from "./lib/session";
import { Loading, Toaster } from "./ui/core";
import { Footer, Header } from "./ui/shell";
import { Home } from "./pages/home";
import { NotFound } from "./pages/not-found";

const Explore = lazy(() => import("./pages/explore").then((m) => ({ default: m.Explore })));
const NewRepo = lazy(() => import("./pages/new-repo").then((m) => ({ default: m.NewRepo })));
const SearchPage = lazy(() => import("./pages/search").then((m) => ({ default: m.SearchPage })));
const UserSettings = lazy(() => import("./pages/user-settings").then((m) => ({ default: m.UserSettings })));
const Profile = lazy(() => import("./pages/profile").then((m) => ({ default: m.Profile })));
const RepoPage = lazy(() => import("./pages/repo").then((m) => ({ default: m.RepoPage })));
const AgentsDocs = lazy(() => import("./pages/docs").then((m) => ({ default: m.AgentsDocs })));

function Routes() {
  const { path } = useLocation();
  let params: Record<string, string> | null;
  if (path === "/") return <Home />;
  if (path === "/explore") return <Explore />;
  if (path === "/new") return <NewRepo mode="create" />;
  if (path === "/new/import") return <NewRepo mode="import" />;
  if (path === "/search") return <SearchPage />;
  if (path === "/docs" || path === "/docs/agents") return <AgentsDocs />;
  if (path === "/settings") return <UserSettings section="tokens" />;
  if ((params = match("/settings/:section", path))) return <UserSettings section={params.section} />;
  if ((params = match("/:owner", path))) return <Profile owner={params.owner} />;
  if ((params = match("/:owner/:repo/*", path)) ?? (params = match("/:owner/:repo", path))) {
    return <RepoPage owner={params.owner} name={params.repo} rest={params["*"] ?? ""} />;
  }
  return <NotFound />;
}

function App() {
  return (
    <div class="app">
      <Header />
      <main class="main">
        <Suspense fallback={<Loading />}>
          <Routes />
        </Suspense>
      </main>
      <Footer />
      <Toaster />
    </div>
  );
}

startRouter();
void loadSession();
render(<App />, document.getElementById("app")!);
