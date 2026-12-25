async function request(path, options = {}) {
	const res = await fetch(path, {
		credentials: 'include',
		cache: 'no-store',
		headers: {
			'Content-Type': 'application/json',
			...(options.headers || {}),
		},
		...options,
	});

	if (!res.ok) {
		const err = new Error(`HTTP ${res.status}`);
		err.status = res.status;
		throw err;
	}

	return res.json();
}

export const api = {
	getSession: () => request('/api/session'),
	getMeters: () => request('/api/meters'),
	getNotifications: () => request('/api/notifications'),
	dismissNotification: (payload) =>
		request('/api/notifications/dismiss', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	getAlarms: () => request('/api/alarms'),
	getAlarm: (id) => request(`/api/alarms/${encodeURIComponent(id)}`),
	createAlarm: (payload) =>
		request('/api/alarms', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	updateAlarm: (id, payload) =>
		request(`/api/alarms/${encodeURIComponent(id)}`, {
			method: 'PUT',
			body: JSON.stringify(payload),
		}),
	deleteAlarm: (id) =>
		request(`/api/alarms/${encodeURIComponent(id)}`, {
			method: 'DELETE',
		}),
};
