import React, { useEffect, useState } from 'react';
import { api } from '../api';

export function AlarmsPage({ onEditAlarm, refreshKey = 0 }) {
	const [groups, setGroups] = useState([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState(null);

	useEffect(() => {
		let active = true;
		setLoading(true);
		api
			.getAlarms()
			.then((data) => {
				if (!active) return;
				setGroups(Array.isArray(data) ? data : data.groups || []);
				setError(null);
			})
			.catch((err) => {
				if (!active) return;
				setError(err instanceof Error ? err.message : 'Failed to load alarms');
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, [refreshKey]);

	return (
		<div className="stack">
			{error && <div className="banner error">{error}</div>}
			{loading && <div className="card">Loading alarms…</div>}
			{!loading && groups.length === 0 && <div className="card muted">No alarms configured.</div>}

			{groups.map((group) => (
				<section key={group.group_name || 'default'} className="stack">
					<h2 className="group-heading">{group.group_name || 'Alarms'}</h2>
					{(group.alarms || []).map((alarm) => (
						<article key={alarm.id} className="card alarm-row">
							<div>
								<strong>{alarm.name || `Alarm #${alarm.id}`}</strong>
								<div className="muted">
									Serial {alarm.serial} · {alarm.condition || 'Rule'}
								</div>
							</div>
							<button
								type="button"
								className="pill-btn ghost"
								onClick={() => onEditAlarm && onEditAlarm(alarm.id)}
							>
								Edit
							</button>
						</article>
					))}
				</section>
			))}
		</div>
	);
}
