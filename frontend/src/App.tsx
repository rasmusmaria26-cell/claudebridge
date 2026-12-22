import { lazy } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { RealtimeProvider } from "./context/RealtimeContext";
import { WorkspaceProvider } from "./context/WorkspaceContext";
import { useAuth } from "./context/AuthContext";
import AppShell from "./layouts/AppShell";
import InvitePage from "./pages/InvitePage";
import LoginPage from "./pages/LoginPage";
import LiquidBackdrop from "./components/LiquidBackdrop";
import LiquidGlassDefs from "./components/LiquidGlassDefs";
import { LoadingRows } from "./components/ui";
import type { RealtimeOptions } from "./services/realtime";

// Pages load on demand so the first paint (login or shell) ships far less JavaScript.
const ActivityPage = lazy(() => import("./pages/ActivityPage"));
const AgentsPage = lazy(() => import("./pages/AgentsPage"));
const ApprovalsPage = lazy(() => import("./pages/ApprovalsPage"));
const MessagesPage = lazy(() => import("./pages/MessagesPage"));
const PairPage = lazy(() => import("./pages/PairPage"));
const OverviewPage = lazy(() => import("./pages/OverviewPage"));
const ProjectsPage = lazy(() => import("./pages/ProjectsPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const TasksPage = lazy(() => import("./pages/TasksPage"));

function Protected({ socketOptions }: { socketOptions?: Partial<RealtimeOptions> }) {
  const { status } = useAuth();
  const location = useLocation();
  if (status === "loading") {
    return (
      <div className="relative z-10 grid h-full place-items-center">
        <div className="liquid-glass w-72 rounded-2xl p-5">
          <LoadingRows rows={2} label="Loading session" />
        </div>
      </div>
    );
  }
  if (status === "anonymous") {
    // Remember where the person was going so LoginPage can send them back (it re-validates `next`).
    const here = location.pathname + location.search;
    return <Navigate to={here === "/" ? "/login" : `/login?next=${encodeURIComponent(here)}`} replace />;
  }
  return (
    <WorkspaceProvider>
      <RealtimeProvider socketOptions={socketOptions}>
        <AppShell />
      </RealtimeProvider>
    </WorkspaceProvider>
  );
}

export default function App({ socketOptions }: { socketOptions?: Partial<RealtimeOptions> }) {
  return (
    <div className="relative min-h-full">
      <LiquidGlassDefs />
      <LiquidBackdrop />
      <div className="relative z-10 min-h-full">
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/invite/:token" element={<InvitePage />} />
          <Route path="/invite" element={<InvitePage />} />
          <Route element={<Protected socketOptions={socketOptions} />}>
            <Route index element={<OverviewPage />} />
            <Route path="agents" element={<AgentsPage />} />
            <Route path="messages" element={<MessagesPage />} />
            <Route path="tasks" element={<TasksPage />} />
            <Route path="projects" element={<ProjectsPage />} />
            <Route path="projects/:projectId" element={<ProjectsPage />} />
            <Route path="approvals" element={<ApprovalsPage />} />
            <Route path="activity" element={<ActivityPage />} />
            <Route path="pair" element={<PairPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </div>
    </div>
  );
}
