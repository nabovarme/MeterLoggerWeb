const APP_HOME_URL = '/index.html';

// Force the new service worker to activate immediately upon downloading
self.addEventListener('install', function(event) {
	self.skipWaiting();
});

// Take control of all open tabs as soon as it activates
self.addEventListener('activate', function(event) {
	event.waitUntil(clients.claim());
});

self.addEventListener('push', function(event) {
	if (!event.data) return;

	let payload = {};
	try {
		payload = event.data.json();
	} catch (e) {
		payload = { title: 'MeterLogger Alert', body: event.data.text() };
	}

	const tag = payload.tag || 'meter-alarm-default';
	let alarmId = payload.alarm_id !== undefined && payload.alarm_id !== null ? String(payload.alarm_id) : '';
	let notificationId =
		payload.notification_id !== undefined && payload.notification_id !== null
			? String(payload.notification_id)
			: '';

	if (payload.url) {
		try {
			const parsedUrl = new URL(payload.url, self.location.origin);
			if (!alarmId) {
				alarmId = parsedUrl.searchParams.get('alarm_id') || '';
			}
			if (!notificationId) {
				notificationId = parsedUrl.searchParams.get('id') || '';
			}
		} catch (e) {
			// Ignore malformed URLs
		}
	}

	const options = {
		body: payload.body || 'New alert from MeterLogger',
		icon: payload.icon || '/android-chrome-192x192.png',
		badge: payload.badge || '/favicon-32x32.png',
		image: payload.image,
		tag: tag, // Automatically replaces previous active notifications with this tag
		renotify: payload.renotify !== undefined ? payload.renotify : true,
		// Safari fix: Ensure strict boolean to prevent background assertion leaks
		requireInteraction: payload.requireInteraction === true,
		vibrate: payload.vibrate || [100, 50, 100],
		data: {
			url: payload.url || '/',
			alarm_id: alarmId,
			notification_id: notificationId,
			actionUrls: {}
		}
	};

	// Map action buttons securely
	if (payload.actions && Array.isArray(payload.actions)) {
		options.actions = payload.actions.map(actionObj => {
			if (actionObj.url) {
				options.data.actionUrls[actionObj.action] = actionObj.url;
			}
			return {
				action: actionObj.action,
				title: actionObj.title,
				icon: actionObj.icon
			};
		});
	}

	// Wait for the notification to show, and catch any OS-level rejections
	// to prevent the worker from crashing if Safari blocks it.
	event.waitUntil(
		self.registration.showNotification(payload.title || 'MeterLogger', options)
			.catch(err => console.error('Failed to show notification:', err))
	);
});

function postOverlayMessage(client, key, alarmId, notificationId) {
	return Promise.resolve(
		client.postMessage({
			type: 'OPEN_NOTIFICATIONS_OVERLAY',
			key: key,
			alarm_id: alarmId,
			id: notificationId,
			notification_id: notificationId
		})
	);
}

self.addEventListener('notificationclick', function(event) {
	event.notification.close();

	const notifData = event.notification.data || {};
	let targetUrl = notifData.url || '/';

	// If the user clicked a specific action button, override the targetUrl
	if (event.action && notifData.actionUrls && notifData.actionUrls[event.action]) {
		targetUrl = notifData.actionUrls[event.action];
	}

	event.waitUntil(
		clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(clientList) {
			const targetUrlObj = new URL(targetUrl, self.location.origin);
			const targetFullUrl = targetUrlObj.href;
			const targetPath = targetUrlObj.pathname;

			// Handle /notifications.html via the in-app slide-up overlay
			if (targetPath === '/notifications.html') {
				const key = targetUrlObj.searchParams.get('key') || '';
				const alarmId =
					targetUrlObj.searchParams.get('alarm_id') ||
					(notifData.alarm_id ? String(notifData.alarm_id) : '');
				const notificationId =
					targetUrlObj.searchParams.get('id') ||
					(notifData.notification_id ? String(notifData.notification_id) : '');

				// 1. If the web app is already open, focus it and open the overlay via postMessage
				for (let i = 0; i < clientList.length; i++) {
					const client = clientList[i];
					try {
						const clientUrlObj = new URL(client.url);
						if (
							clientUrlObj.origin === self.location.origin &&
							clientUrlObj.pathname !== '/notifications.html' &&
							'focus' in client
						) {
							return client.focus().then(function(focusedClient) {
								const activeClient = focusedClient || client;
								return postOverlayMessage(activeClient, key, alarmId, notificationId).then(function() {
									return activeClient;
								});
							}).catch(function(err) {
								console.warn('Could not focus/post overlay message:', err);
								return postOverlayMessage(client, key, alarmId, notificationId);
							});
						}
					} catch (e) {
						console.warn('Could not parse client URL:', client.url);
					}
				}

				// 2. Otherwise, open the app home page with overlay query parameters
				const fallbackUrl = new URL(APP_HOME_URL, self.location.origin);
				fallbackUrl.searchParams.set('notifications', '1');
				if (key) fallbackUrl.searchParams.set('key', key);
				if (alarmId) fallbackUrl.searchParams.set('alarm_id', alarmId);
				if (notificationId) fallbackUrl.searchParams.set('id', notificationId);

				if (clients.openWindow) {
					return clients.openWindow(fallbackUrl.href);
				}
				return Promise.resolve();
			}

			// Default behavior for action buttons (View Meter / Snooze) and other URLs
			for (let i = 0; i < clientList.length; i++) {
				const client = clientList[i];

				try {
					const clientUrlObj = new URL(client.url);
					// Only reuse same-origin tabs matching the intended path
					if (
						clientUrlObj.origin === self.location.origin &&
						clientUrlObj.pathname === targetPath &&
						'focus' in client
					) {
						if (client.url !== targetFullUrl && 'navigate' in client) {
							return client.navigate(targetFullUrl).then(function(navClient) {
								return (navClient || client).focus();
							});
						}
						return client.focus();
					}
				} catch (e) {
					console.warn('Could not parse client URL:', client.url);
				}
			}

			// Otherwise, open a new window/tab
			if (clients.openWindow) {
				return clients.openWindow(targetFullUrl);
			}
			return Promise.resolve();
		})
	);
});
