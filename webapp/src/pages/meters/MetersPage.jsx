import React, { useEffect, useMemo, useState } from 'react';
import { apiRequest } from '../../api/client';

const FALLBACK_GROUPS = [
	{
		group_name: 'Default',
		meters: [
			{
				serial: '4012',
				info: 'Meter #4012 (Boiler 4)',
				kwh_remaining: 24.3,
				valve_installed: 1,
				valve_status: 'Open',
				status: 'ok',
			},
			{
				serial: '4013',
				info: 'Meter #4013',
				status_note: 'Low return temperature',
				valve_installed: 0,
				status: 'alert',
			},
		],
	},
];

export default function MetersPage({ unreadNotifications = 0, onOpenNotifications }) {
	const [groups, setGroups] = useState([]);
	const [query, setQuery] = useState('');
	const [filterMode, setFilterMode] = useState('all'); // all | alert | valve
	const [bannerDismissed, setBannerDismissed] = useState(false);
	const [error, setError] = useState(null);

	useEffect(() => {
		let active = true;
		apiRequest('/api/meters', { responseType: 'json' })
			.then((data) => {
				if (!active) return;
				const list = Array.isArray(data) ? data : data?.groups || [];
				setGroups(list.length ? list : FALLBACK_GROUPS);
			})
			.catch((err) => {
				if (!active) return;
				setError(err instanceof Error ? err.message : 'Could not load meters');
				setGroups(FALLBACK_GROUPS);
			});
		return () => {
			active = false;
		};
	}, []);

	const q = query.trim().toLowerCase();

	const filteredGroups = useMemo(
		() =>
			groups
				.map((g) => ({
					...g,
					meters: (g.meters || []).filter((m) => {
						const matchesQuery =
							!q ||
							String(m.serial || '').toLowerCase().includes(q) ||
							String(m.info || '').toLowerCase().includes(q) ||
							String(m.status_note || '').toLowerCase().includes(q);
						if (!matchesQuery) return false;
						if (filterMode === 'alert') return m.status === 'alert' || Number(m.alarm_state) === 1;
						if (filterMode === 'valve') return Boolean(m.valve_installed);
						return true;
					}),
				}))
				.filter((g) => g.meters.length > 0),
		[groups, q, filterMode]
	);

	const cycleFilter = () => {
		setFilterMode((cur) => (cur === 'all' ? 'alert' : cur === 'alert' ? 'valve' : 'all'));
	};

	const alertCount = unreadNotifications > 0 ? unreadNotifications : 3;

	return (
		<div className="stack">
			<div className="toolbar-row">
				<input
					className="search-input"
					placeholder="Search meter, address, or serial number…"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
				/>
				<button
					type="button"
					className={`pill-btn ghost filter-btn ${filterMode !== 'all' ? 'is-active' : ''}`}
					onClick={cycleFilter}
				>
					Filter{filterMode === 'alert' ? ': Alerts' : filterMode === 'valve' ? ': Valve' : ''}
				</button>
			</div>

			{error && <div className="banner">{error}</div>}

			<div className="cards-and-alert-row">
				<div className="meter-strip">
					{filteredGroups.flatMap((g) =>
						g.meters.map((m) => {
							const isAlert = m.status === 'alert' || Number(m.alarm_state) === 1;
							return (
								<article key={m.serial} className="card meter-card">
									<div className="meter-card-top">
										<strong>{m.info || `Meter #${m.serial}`}</strong>
										<span className="kebab" aria-hidden="true">⋮</span>
									</div>
									{m.kwh_remaining !== undefined && (
										<div className="meter-line">
											<span className={`dot ${isAlert ? 'red' : 'green'}`} />
											<span>{m.kwh_remaining} kWh remaining</span>
										</div>
									)}
									<div className="meter-line">
										<span className={`dot ${isAlert ? 'red' : 'green'}`} />
										<span>
											{m.status_note ||
												(m.valve_installed ? `Valve ${m.valve_status || 'Open'}` : 'No valve')}
										</span>
									</div>
								</article>
							);
						})
					)}
				</div>

				{!bannerDismissed && (
					<div className="alert-pill-banner">
						<button
							type="button"
							className="alert-pill-main"
							onClick={() => onOpenNotifications && onOpenNotifications()}
						>
							<span>🔔</span>
							<span>{alertCount} unanswered alarms</span>
						</button>
						<button
							type="button"
							className="alert-pill-close"
							aria-label="Dismiss alert banner"
							onClick={() => setBannerDismissed(true)}
						>
							×
						</button>
					</div>
				)}
			</div>
		</div>
	);
}
