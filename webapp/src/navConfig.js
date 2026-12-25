export const NAV_GROUPS = [
	{ id: 'overview', label: 'Overview', sheetLabel: 'Overview & Operations', defaultOpen: true },
	{ id: 'admin', label: 'Network & Admin', sheetLabel: 'Admin & Network', adminOnly: true, defaultOpen: true },
	{ id: 'system', label: 'Settings', sheetLabel: 'Account & System', defaultOpen: true },
];

export const NAV_ITEMS = [
	{ id: 'meters', label: 'Meters', sheetLabel: 'Meters & Usage', path: '/meters', group: 'overview', showInTabbar: true },
	{ id: 'notifications', label: 'Notifications', sheetLabel: 'Notifications (3 active)', path: '/notifications', group: 'overview', showInTabbar: true },
	{ id: 'alarms', label: 'Alarms', sheetLabel: 'Alarms & Templates', path: '/alarms', group: 'overview', adminOnly: true, showInTabbar: true },

	{ id: 'network', label: 'Meters Tree', sheetLabel: 'Network Tree (Meters Tree)', path: '/network', group: 'admin', adminOnly: true },
	{ id: 'wifi', label: 'Wi-Fi Mesh & RSSI', sheetLabel: 'Wi-Fi Mesh & Scanning', path: '/wifi', group: 'admin', adminOnly: true },
	{ id: 'payments', label: 'Pending Payments', path: '/payments', group: 'admin', adminOnly: true },
	{ id: 'sms', label: 'Sent SMS', path: '/sms-sent', group: 'admin', adminOnly: true },
	{ id: 'firmware', label: 'Firmware (OTA)', sheetLabel: 'Firmware & OTA Rebuild', path: '/firmware', group: 'admin', adminOnly: true },

	{ id: 'templates', label: 'Alarm Templates', path: '/templates', group: 'system', adminOnly: true },
	{ id: 'settings', label: 'Notifications', sheetLabel: 'Notification Settings', path: '/settings', group: 'system' },
	{ id: 'profile', label: 'User Profile', path: '/profile', group: 'system' },
];
