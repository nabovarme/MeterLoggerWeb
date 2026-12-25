import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';

export function NotificationsPage({ onCountChange, onEditAlarm, onOpenDetail }) {
	const [items, setItems] = useState([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(null);

	const load = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await api.getNotifications();
			const list = res.notifications || [];
			setItems(list);
			if (onCountChange) onCountChange(list.length);
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to load notifications');
		} finally {
			setLoading(false);
		}
	}, [onCountChange]);

	useEffect(() => {
		load();
	}, [load]);

	const dismissOne = async (id) => {
		await api.dismissNotification({ id });
		await load();
	};

	const dismissAll = async () => {
		await api.dismissNotification({ all: true });
		await load();
	};

	const handleDetails = (n) => {
		if (n.alarm_id && onEditAlarm) {
			onEditAlarm(n.alarm_id);
			return;
		}
		if (onOpenDetail) {
			onOpenDetail(n);
		}
	};

	return (
		<div className="stack">
			<div className="section-toolbar">
				<h2>Active notifications</h2>
				{items.length > 0 && (
					<button type="button" className="pill-btn danger" onClick={dismissAll}>
						Delete all
					</button>
				)}
			</div>

			{error && <div className="banner error">{error}</div>}
			{loading && <div className="card">Loading…</div>}
			{!loading && items.length === 0 && <div className="card muted">No active notifications.</div>}

			{items.map((n) => (
				<article key={n.id} className="card notif-card">
					<div className="notif-top">
						<div>
							<strong>{n.title || 'Notification'}</strong>
							<span className="muted"> · {n.time_str || ''}</span>
						</div>
						{n.bucket_count && n.bucket_count > 1 && (
							<span className="pill-badge">+{n.bucket_count - 1}</span>
						)}
					</div>
					<p>{n.message}</p>
					<div className="notif-actions">
						{(n.alarm_id || n.detail_url || n.serial) && (
							<button
								type="button"
								className="pill-btn ghost"
								onClick={() => handleDetails(n)}
							>
								Details
							</button>
						)}
						<button type="button" className="pill-btn ghost" onClick={() => dismissOne(n.id)}>
							Dismiss
						</button>
					</div>
				</article>
			))}
		</div>
	);
}
