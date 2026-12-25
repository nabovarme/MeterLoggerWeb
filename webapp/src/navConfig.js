export const NAV_GROUPS = [
	{ id: 'overview', label: 'OVERVIEW', sheetLabel: 'Overview & Operations', adminOnly: false },
	{ id: 'admin', label: 'NETWORK & ADMIN', sheetLabel: 'Admin & Network', adminOnly: true },
	{ id: 'system', label: 'SETTINGS', sheetLabel: 'Account & System', adminOnly: false },
];

export const NAV_ITEMS = [
	{ id: 'meters', path: '/meters', label: 'Meters', sheetLabel: 'Meters & Usage', group: 'overview', showInTabbar: true },
	{ id: 'notifications', path: '/notifications', label: 'Notifications', sheetLabel: 'Notifications (3 active)', group: 'overview', showInTabbar: true },
	{ id: 'alarms', path: '/alarms', label: 'Alarms', sheetLabel: 'Alarms & Templates', group: 'overview', showInTabbar: true },
	{ id: 'network', path: '/network', label: 'Network Tree', group: 'admin', adminOnly: true },
	{ id: 'wifi-mesh', path: '/wifi-mesh', label: 'Wi-Fi Mesh & RSSI', group: 'admin', adminOnly: true },
	{ id: 'payments', path: '/payments', label: 'Pending Payments', group: 'admin', adminOnly: true },
	{ id: 'sms', path: '/sms', label: 'Sent SMS', group: 'admin', adminOnly: true },
	{ id: 'firmware', path: '/firmware', label: 'Firmware (OTA)', sheetLabel: 'Firmware & OTA Rebuild', group: 'admin', adminOnly: true },
	{ id: 'alarm-templates', path: '/alarm-templates', label: 'Alarm Templates', group: 'system', adminOnly: true },
	{ id: 'notification-settings', path: '/notification-settings', label: 'Notifications', sheetLabel: 'Notification Settings', group: 'system' },
	{ id: 'profile', path: '/profile', label: 'System', sheetLabel: 'User Profile', group: 'system' },
];
