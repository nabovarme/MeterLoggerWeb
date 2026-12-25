import React, { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { ShellLayout } from './components/ShellLayout';
import { AlarmSheet } from './components/AlarmSheet';
import { MetersPage } from './pages/MetersPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { AlarmsPage } from './pages/AlarmsPage';

const BASE_PATH = '/webapp';

function normalizePath(pathname) {
	let clean = pathname || '/meters';
	if (clean.startsWith(BASE_PATH)) {
		clean = clean.slice(BASE_PATH.length) || '/meters';
	}
	if (clean === '/') return '/meters';
	return clean;
}

const toInternalPath = (rawUrl) => {
	if (!rawUrl) return '/meters';
	try {
		const parsed = new URL(rawUrl, window.location.origin);
		return parsed.origin === window.location.origin
			? normalizePath(`${parsed.pathname}${parsed.search}`)
			: '/meters';
	} catch {
		return rawUrl.startsWith('/') ? normalizePath(rawUrl) : '/meters';
	}
};

export function App() {
	const [session, setSession] = useState({
		authenticated: true,
		is_admin: true,
		phone: '+45 12 34 56 78',
		username: 'admin',
		admin_groups: [],
	});
	const [activePath, setActivePath] = useState(() => normalizePath(window.location.pathname));
	const [unreadNotifications, setUnreadNotifications] = useState(3);
	const [editingAlarmId, setEditingAlarmId] = useState(null);
	const [creatingAlarm, setCreatingAlarm] = useState(false);
	const [alarmsRefreshKey, setAlarmsRefreshKey] = useState(0);

	const navigate = useCallback((path) => {
		const target = normalizePath(path);
		setActivePath(target);
		window.history.pushState({}, '', `${BASE_PATH}${target}`);
	}, []);

	useEffect(() => {
		const onPopState = () => setActivePath(normalizePath(window.location.pathname));
		window.addEventListener('popstate', onPopState);
		return () => window.removeEventListener('popstate', onPopState);
	}, []);

	useEffect(() => {
		api
			.getSession()
			.then((data) => setSession(data))
			.catch(() => {
				// Keep preview session until /api/session is wired on mod_perl2
			});

		api
			.getNotifications()
			.then((data) => {
				const list = data.notifications || [];
				setUnreadNotifications(list.length);
			})
			.catch(() => {});
	}, []);

	return (
		<ShellLayout
			session={session}
			activePath={activePath}
			unreadNotifications={unreadNotifications}
			onNavigate={navigate}
			onOpenNewAlarm={() => setCreatingAlarm(true)}
		>
			{(activePath === '/meters' || activePath === '/') && (
				<MetersPage
					unreadNotifications={unreadNotifications}
					onOpenNotifications={() => navigate('/notifications')}
				/>
			)}

			{activePath === '/notifications' && (
				<NotificationsPage
					onCountChange={setUnreadNotifications}
					onEditAlarm={(id) => setEditingAlarmId(id)}
					onOpenDetail={(n) => {
						if (n.alarm_id) {
							setEditingAlarmId(n.alarm_id);
							return;
						}
						navigate(toInternalPath(n.detail_url || n.url));
					}}
				/>
			)}

			{activePath === '/alarms' && (
				<AlarmsPage
					refreshKey={alarmsRefreshKey}
					onEditAlarm={(id) => setEditingAlarmId(id)}
				/>
			)}

			{!['/meters', '/', '/notifications', '/alarms'].includes(activePath) && (
				<div className="card">
					<h2>{activePath.replace('/', '') || 'Overview'}</h2>
					<p className="muted">
						This section stays on the legacy mod_perl2 view or can be wired to its JSON endpoint next.
					</p>
				</div>
			)}

			{(editingAlarmId !== null || creatingAlarm) && (
				<AlarmSheet
					alarmId={editingAlarmId}
					isCreate={creatingAlarm}
					onClose={() => {
						setEditingAlarmId(null);
						setCreatingAlarm(false);
					}}
					onSaved={() => setAlarmsRefreshKey((k) => k + 1)}
					onDeleted={() => setAlarmsRefreshKey((k) => k + 1)}
				/>
			)}
		</ShellLayout>
	);
}
