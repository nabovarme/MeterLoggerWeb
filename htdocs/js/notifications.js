const params = new URLSearchParams(window.location.search);
const highlightKey = params.get('key') || '';

const SNOOZE_STEPS = [
	{ label: '15 minutes', seconds: 900 },
	{ label: '30 minutes', seconds: 1800 },
	{ label: '1 hour', seconds: 3600 },
	{ label: '2 hours', seconds: 7200 },
	{ label: '4 hours', seconds: 14400 },
	{ label: '8 hours', seconds: 28800 },
	{ label: '12 hours', seconds: 43200 },
	{ label: '24 hours', seconds: 86400 },
	{ label: '2 days', seconds: 172800 },
	{ label: '7 days', seconds: 604800 }
];

function updateDeleteAllState() {
	const btn = document.getElementById('delete-all-btn');
	if (!btn) return;
	const count = document.querySelectorAll('#list .swipe-row').length;
	btn.disabled = count === 0;
}

async function loadNotifications() {
	const list = document.getElementById('list');
	try {
		const res = await fetch('/api/notifications', { credentials: 'include' });
		if (res.status === 403) {
			list.innerHTML = '<div class="empty">You are not logged in.</div>';
			updateDeleteAllState();
			return;
		}
		const data = await res.json();
		const items = data.notifications || [];

		if (!items.length) {
			list.innerHTML = '<div class="empty">No new notifications</div>';
			updateDeleteAllState();
			return;
		}

		list.innerHTML = '';
		items.forEach(item => list.appendChild(createRow(item)));
		updateDeleteAllState();
	} catch (err) {
		list.innerHTML = '<div class="empty">Failed to load notifications.</div>';
		updateDeleteAllState();
	}
}

function createRow(item) {
	const hasSnooze = !!item.snooze_auth_key;

	const row = document.createElement('div');
	row.className = 'swipe-row';

	const del = document.createElement('div');
	del.className = 'delete-action';
	del.textContent = 'Delete';
	del.onclick = () => dismissItem(item.id, row);

	const card = document.createElement('div');
	card.className = 'card' + (highlightKey && item.snooze_auth_key === highlightKey ? ' highlight' : '');

	const defaultIndex = getClosestStepIndex(item.default_snooze || 1800);
	const snoozePanel = hasSnooze ? `
		<div class="snooze-panel">
			<div class="snooze-header">
				<span>Snooze</span>
				<span class="snooze-label">${SNOOZE_STEPS[defaultIndex].label}</span>
			</div>
			<div class="snooze-controls">
				<input type="range" class="snooze-slider" min="0" max="${SNOOZE_STEPS.length - 1}" step="1" value="${defaultIndex}">
				<button class="btn confirm">Snooze</button>
			</div>
		</div>
	` : '';

	card.innerHTML = `
		<div class="card-top">
			<div class="title">${escapeHtml(item.title || 'Notification')}</div>
			<div class="time">${escapeHtml(item.time_str || '')}</div>
		</div>
		<div class="body">${escapeHtml(item.message || '')}</div>
		${snoozePanel}
		<div class="status"></div>
	`;

	if (hasSnooze) {
		const slider = card.querySelector('.snooze-slider');
		const label = card.querySelector('.snooze-label');
		const confirmBtn = card.querySelector('.btn.confirm');

		slider.addEventListener('input', () => {
			label.textContent = SNOOZE_STEPS[Number(slider.value)].label;
		});

		confirmBtn.addEventListener('click', () => {
			const seconds = SNOOZE_STEPS[Number(slider.value)].seconds;
			snoozeAlarm(item.snooze_auth_key, seconds, card);
		});
	}

	attachSwipe(card, () => dismissItem(item.id, row));

	row.appendChild(del);
	row.appendChild(card);
	return row;
}

function getClosestStepIndex(seconds) {
	let closest = 0;
	let minDiff = Math.abs(SNOOZE_STEPS[0].seconds - Number(seconds));
	for (let i = 1; i < SNOOZE_STEPS.length; i++) {
		const diff = Math.abs(SNOOZE_STEPS[i].seconds - Number(seconds));
		if (diff < minDiff) {
			minDiff = diff;
			closest = i;
		}
	}
	return closest;
}

async function snoozeAlarm(authKey, seconds, card) {
	const status = card.querySelector('.status');
	try {
		const res = await fetch(`/api/snooze/${encodeURIComponent(authKey)}/${seconds}`);
		const data = await res.json();
		if (data.authorized) {
			status.textContent = `Snoozed for ${data.alarm.snooze_human}`;
		} else {
			status.textContent = 'Could not snooze this alarm.';
		}
	} catch (e) {
		status.textContent = 'Network error while snoozing.';
	}
}

async function dismissItem(id, row) {
	row.style.opacity = '0';
	setTimeout(() => {
		row.remove();
		const list = document.getElementById('list');
		if (!list.querySelector('.swipe-row')) {
			list.innerHTML = '<div class="empty">No new notifications</div>';
		}
		updateDeleteAllState();
	}, 200);
	await fetch('/api/notifications', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		credentials: 'include',
		body: JSON.stringify({ id: Number(id) })
	});
}

async function dismissAll() {
	if (!confirm('Delete all notifications from the list?')) return;

	const res = await fetch('/api/notifications', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		credentials: 'include',
		body: JSON.stringify({ all: true })
	});

	if (res.ok) {
		document.getElementById('list').innerHTML = '<div class="empty">No new notifications</div>';
		updateDeleteAllState();
	}
}

function attachSwipe(card, onFullSwipe) {
	let startX = 0;
	let currentX = 0;
	let dragging = false;

	card.addEventListener('touchstart', e => {
		if (e.target.closest('input[type="range"], button')) return;
		startX = e.touches[0].clientX;
		dragging = true;
		card.style.transition = 'none';
	}, { passive: true });

	card.addEventListener('touchmove', e => {
		if (!dragging) return;
		const dx = e.touches[0].clientX - startX;
		if (dx < 0) {
			currentX = Math.max(dx, -160);
			card.style.transform = `translateX(${currentX}px)`;
		} else {
			currentX = 0;
			card.style.transform = 'translateX(0)';
		}
	}, { passive: true });

	card.addEventListener('touchend', () => {
		if (!dragging) return;
		dragging = false;
		card.style.transition = 'transform 0.2s ease';
		if (currentX < -130) {
			card.style.transform = 'translateX(-100%)';
			onFullSwipe();
		} else if (currentX < -45) {
			card.style.transform = 'translateX(-92px)';
		} else {
			card.style.transform = 'translateX(0)';
		}
		currentX = 0;
	});
}

function escapeHtml(str) {
	return String(str).replace(/[&<>"']/g, s => ({
		'&': '&amp;',
		'<': '&lt;',
		'>': '&gt;',
		'"': '&quot;',
		"'": '&#39;'
	}[s]));
}

loadNotifications();
