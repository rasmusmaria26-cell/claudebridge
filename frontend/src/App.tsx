import { Navigate, Route, Routes } from "react-router-dom";
import { RealtimeProvider } from "./context/RealtimeContext";
import { WorkspaceProvider } from "./context/WorkspaceContext";
import { useAuth } from "./context/AuthContext";
import AppShell from "./layouts/AppShell";
import ActivityPage from "./pages/ActivityPage";
import AgentsPage from "./pages/AgentsPage";
import ApprovalsPage from "./pages/ApprovalsPage";
import InvitePage from "./pages/InvitePage";
import LoginPage from "./pages/LoginPage";
import MessagesPage from "./pages/MessagesPage";
import OverviewPage from "./pages/OverviewPage";
import ProjectsPage from "./pages/ProjectsPage";
import SettingsPage from "./pages/SettingsPage";
import TasksPage from "./pages/TasksPage";
import LiquidBackdrop from "./components/LiquidBackdrop";
import LiquidGlassDefs from "./components/LiquidGlassDefs";
import { LoadingRows } from "./components/ui";
import type { RealtimeOptions } from "./services/realtime";

function Protected({ socketOptions }: { socketOptions?: Partial<RealtimeOptions> }) {
  const { status } = useAuth();
  if (status === "loading") {
    return (
      <div className="relative z-10 grid h-full place-items-center">
        <div className="liquid-glass w-72 rounded-2xl p-5">
          <LoadingRows rows={2} label="Loading session" />
        </div>
      </div>
    );
  }
  if (status === "anonymous") return <Navigate to="/login" replace />;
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
            <Route path="settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </div>
    </div>
  );
}
