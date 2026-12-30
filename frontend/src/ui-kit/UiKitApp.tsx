import { Navigate, Route, Routes } from 'react-router-dom';
import { ToastProvider } from '../shared/ds';
import { KitComponents } from './KitComponents';
import { KitLayout } from './KitLayout';
import { DemoChat } from './demo/DemoChat';
import { DemoContextPanel } from './demo/DemoContextPanel';
import { DemoProjectOverview } from './demo/DemoProjectOverview';
import { DemoSettings } from './demo/DemoSettings';
import { DemoTasks } from './demo/DemoTasks';
import { DemoTeam } from './demo/DemoTeam';
import './kit.css';

export default function UiKitApp() {
  return (
    <div className="ds ds-uikit">
      <ToastProvider>
        <Routes>
          <Route element={<KitLayout />}>
            <Route path="/ui-kit" element={<KitComponents />} />
            <Route path="/ui-kit/overview" element={<DemoProjectOverview />} />
            <Route path="/ui-kit/tasks" element={<DemoTasks />} />
            <Route path="/ui-kit/team" element={<DemoTeam />} />
            <Route path="/ui-kit/settings" element={<DemoSettings />} />
            <Route path="/ui-kit/panel" element={<DemoContextPanel />} />
            <Route path="/ui-kit/chat" element={<DemoChat />} />
            <Route path="*" element={<Navigate to="/ui-kit" replace />} />
          </Route>
        </Routes>
      </ToastProvider>
    </div>
  );
}
