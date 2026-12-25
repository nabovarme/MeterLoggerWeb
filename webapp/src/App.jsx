import React, { useCallback, useState } from 'react';
import { SessionProvider, useSession } from './auth/SessionProvider';
import { ShellLayout } from './components/layout/ShellLayout';
import { AlarmSheet } from './components/AlarmSheet';
import MetersPage from './pages/meters/MetersPage';
import NotificationsPage from './pages/notifications/NotificationsPage';
import AlarmsPage from './pages/alarms/AlarmsPage';

function AppShell() {
	const { status, session } = useSession();
	const [activePath, setActivePath] = useState('/meters');
	const [unreadNotifications, setUnreadNotifications] = useState(0);
	const [alarmSheet, setAlarmSheet] = useState({ open: false, alarmId: null, isCreate: false });
	const [alarmsRefreshKey, setAlarmsRefreshKey] = useState(0);

	const handleNavigate = useCallback((path) => {
		setActivePath(path || '/meters');
	}, []);

	const handleOpenNewAlarm = useCallback(() => {
		setAlarmSheet({ open: true, alarmId: null, isCreate: true });
	}, []);

	const handleEditAlarm = useCallback((alarmId) => {
		setAlarmSheet({ open: true, alarmId, isCreate: false });
	}, []);

	const handleCloseAlarmSheet = useCallback(() => {
		setAlarmSheet((prev) => ({ ...prev, open: false }));
	}, []);

	const handleAlarmMutated = useCallback(() => {
		setAlarmsRefreshKey((k) => k + 1);
	}, []);

	const effectiveSession = session || {
		authenticated: status === 'authenticated',
		is_admin: false,
		phone: '',
		username: '',
	};

	let content;
	if (activePath === '/notifications') {
		content = (
			<NotificationsPage
				onCountChange={setUnreadNotifications}
				onEditAlarm={handleEditAlarm}
			/>
		);
	} else if (activePath === '/alarms') {
		content = (
			<AlarmsPage
				onEditAlarm={handleEditAlarm}
				refreshKey={alarmsRefreshKey}
			/>
		);
	} else {
		content = (
			<MetersPage
				unreadNotifications={unreadNotifications}
				onOpenNotifications={() => handleNavigate('/notifications')}
			/>
		);
	}

	return (
		<>
			<ShellLayout
				session={effectiveSession}
				activePath={activePath}
				unreadNotifications={unreadNotifications}
				onNavigate={handleNavigate}
				onOpenNewAlarm={effectiveSession.is_admin ? handleOpenNewAlarm : undefined}
			>
				{content}
			</ShellLayout>

			{alarmSheet.open && (
				<AlarmSheet
					alarmId={alarmSheet.alarmId}
					isCreate={alarmSheet.isCreate}
					onClose={handleCloseAlarmSheet}
					onSaved={handleAlarmMutated}
					onDeleted={handleAlarmMutated}
				/>
			)}
		</>
	);
}

export function App() {
	return (
		<SessionProvider>
			<AppShell />
		</SessionProvider>
	);
}

export default App;
