import React, { useState } from 'react';
import { NAV_GROUPS, NAV_ITEMS } from '../navConfig';

export function ShellLayout({
	session,
	activePath,
	unreadNotifications,
	onNavigate,
	onOpenNewAlarm,
	children,
}) {
	const [moreOpen, setMoreOpen] = useState(false);
	const [openGroups, setOpenGroups] = useState({
		overview: true,
		admin: true,
		system: true,
	});

	const visibleItems = NAV_ITEMS.filter((item) => !item.adminOnly || session.is_admin);
	const tabbarItems = visibleItems.filter((item) => item.showInTabbar);

	const toggleGroup = (id) => {
		setOpenGroups((prev) => ({ ...prev, [id]: !prev[id] }));
	};

	const renderNavButton = (item, closeSheet = false, useSheetLabel = false) => {
		const active = activePath === item.path;
		const badge = item.id === 'notifications' && unreadNotifications > 0 ? unreadNotifications : null;
		const label = useSheetLabel && item.sheetLabel ? item.sheetLabel : item.label;

		return (
			<button
				key={item.id}
				type="button"
				onClick={() => {
					onNavigate(item.path);
					if (closeSheet) setMoreOpen(false);
				}}
				className={`nav-item ${active ? 'is-active' : ''}`}
			>
				<span>{label}</span>
				{badge !== null && (
					<span className={`nav-badge ${item.id === 'meters' ? 'soft' : ''}`}>{badge}</span>
				)}
			</button>
		);
	};

	const renderGroups = (closeSheet = false, useSheetLabel = false) =>
		NAV_GROUPS.filter((g) => !g.adminOnly || session.is_admin).map((group) => {
			const items = visibleItems.filter((i) => i.group === group.id);
			if (!items.length) return null;
			const isOpen = openGroups[group.id] !== false;

			return (
				<section key={group.id} className="nav-section">
					<button
						type="button"
						className="section-toggle"
						aria-expanded={isOpen}
						onClick={() => toggleGroup(group.id)}
					>
						<span>{useSheetLabel && group.sheetLabel ? group.sheetLabel : group.label}</span>
						<span className="chevron">{isOpen ? '⌄' : '›'}</span>
					</button>
					{isOpen && (
						<div className="section-items">
							{items.map((item) => renderNavButton(item, closeSheet, useSheetLabel))}
						</div>
					)}
				</section>
			);
		});

	return (
		<div className="app-shell">
			<aside className="sidebar">
				<div className="brand-row">
					<span className="brand-mark">⇄</span>
					<span className="sidebar-brand">Nabovarme</span>
				</div>

				<div className="session-chip">
					<strong>
						{session.authenticated
							? `${session.is_admin ? 'Admin: ' : ''}${session.phone || session.username || 'Signed in'}`
							: 'Admin: +45 12 34 56 78'}
					</strong>
					<span className="role-pill">
						{session.is_admin ? 'Administrator' : 'User'}
					</span>
				</div>

				<nav className="sidebar-groups">{renderGroups(false, false)}</nav>

				<a className="nav-item logout-link" href="/logout">
					Sign out
				</a>
			</aside>

			<div className="main-column">
				<header className="topbar">
					<div className="topbar-left">
						<div className="mobile-brand-group">
							<span className="brand-mark">⇄</span>
							<span className="mobile-brand">Nabovarme</span>
							<span className="mobile-chip">
								{session.is_admin ? 'Admin: ' : ''}
								{session.phone || '+45 12 34 56 78'}
							</span>
						</div>
						<h1 className="page-title">
							{activePath === '/meters' || activePath === '/'
								? 'Meters & Network'
								: visibleItems.find((i) => i.path === activePath)?.label || 'Overview'}
						</h1>
					</div>

					{session.is_admin && onOpenNewAlarm && (
						<button type="button" className="pill-btn" onClick={onOpenNewAlarm}>
							+ Create alarm
						</button>
					)}
				</header>

				<main className="content">{children}</main>
			</div>

			<nav className="bottom-tabbar" aria-label="Primary navigation">
				{tabbarItems.map((item) => (
					<button
						key={item.id}
						type="button"
						onClick={() => onNavigate(item.path)}
						className={`tab-btn ${activePath === item.path ? 'is-active' : ''}`}
					>
						<span>{item.label}</span>
						{item.id === 'notifications' && unreadNotifications > 0 && (
							<span className="tab-badge">{unreadNotifications}</span>
						)}
					</button>
				))}
				<button type="button" className="tab-btn" onClick={() => setMoreOpen(true)}>
					More
				</button>
			</nav>

			{moreOpen && (
				<div className="sheet-backdrop" onClick={() => setMoreOpen(false)}>
					<div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
						<div className="sheet-header">
							<h2>Menu / More</h2>
							<button type="button" className="pill-btn ghost" onClick={() => setMoreOpen(false)}>
								Close
							</button>
						</div>
						<div className="sheet-meta">MENU &amp; ADMINISTRATION</div>
						<div className="sheet-groups">
							{renderGroups(true, true)}
							<a className="nav-item logout-link" href="/logout">
								Sign out
							</a>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
