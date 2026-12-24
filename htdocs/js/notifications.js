const params = new URLSearchParams(window.location.search);
const highlightKey = params.get('key') || '';
const highlightAlarmId = params.get('alarm_id') || '';
const isEmbedded = params.get('embed') === '1';
const MAX_SNOOZE_SEC = 31536000; // 1 year

function closeNotifications() {
	if (isEmbedded && window.parent !== window) {
		window.parent.postMessage('close-notifications', '*');
	} else if (window.history.length > 1) {
		window.history.back();
	} else {
		window.location.href = '/index.html';
	}
}

// Human-readable duration (mirrors snooze.html / Perl human_duration)
function humanDuration(seconds) {
	if (seconds === undefined || seconds === null) return '';

	if (seconds >= 31536000) {
		return '1 year';
	}

	let value, unit;
	if (seconds < 60) {
		value = seconds;
		unit = 'second';
	} else if (seconds < 3600) {
		value = Math.floor(seconds / 60);
		unit = 'minute';
	} else if (seconds < 86400) {
		value = Math.floor(seconds / 3600);
		unit = 'hour';
	} else if (seconds < 604800) {
		value = Math.floor(seconds / 86400);
		unit = 'day';
	} else if (seconds < 2678400) {
		value = Math.floor(seconds / 604800);
		unit = 'week';
	} else {
		value = Math.floor(seconds / 2678400);
		unit = 'month';
	}

	if (value !== 1) unit += 's';
	return `${value} ${unit}`;
}

// Snap seconds to nearest display unit (mirrors snooze.html)
function snapToFormatted(seconds) {
	if (seconds < 3600) return Math.round(seconds / 60) * 60;
	if (seconds < 86400) return Math.round(seconds / 3600) * 3600;
	if (seconds < 604800) return Math.round(seconds / 86400) * 86400;
	if (seconds < 2678400) return Math.round(seconds / 604800) * 604800;
	if (seconds < 31536000) return Math.round(seconds / 2678400) * 2678400;
	return Math.round(seconds / 31536000) * 31536000;
}

// Logarithmic slider (0-100) <-> seconds conversion
function sliderToSeconds(value, minSnoozeSec) {
	const safeMin = Math.max(Number(minSnoozeSec) || 60, 1);
	const scale = value / 100;
	return Math.round(safeMin * Math.pow(MAX_SNOOZE_SEC / safeMin, scale));
}

function secondsToSlider(seconds, minSnoozeSec) {
	const sec = Number(seconds) || 0;
	const safeMin = Math.max(Number(minSnoozeSec) || 60, 1);
	if (sec <= safeMin) return 0;

	const pos = Math.log(sec / safeMin) / Math.log(MAX_SNOOZE_SEC / safeMin) * 100;
	return (isNaN(pos) || !isFinite(pos)) ? 0 : Math.min(100, Math.max(0, pos));
}

function updateDeleteAllState() {
	const btn = document.getElementById('delete-all-btn');
	if (!btn) return;
	const count = document.querySelectorAll('#list .swipe-row').length;
	btn.disabled = count === 0;
}

function isSafeNotificationUrl(rawUrl) {
	try {
		const parsed = new URL(rawUrl, window.location.origin);
		return parsed.protocol === 'https:' || parsed.protocol === 'http:';
	} catch (e) {
		return false;
	}
}

function getLinkPillLabel(urlStr) {
	try {
		const parsed = new URL(urlStr, window.location.origin);
		if (parsed.pathname.includes('detail.epl')) {
			return 'details';
		}
		if (parsed.pathname.includes('alarms_detail.epl')) {
			return 'settings';
		}
		if (parsed.pathname.includes('snooze.html')) {
			return 'snooze';
		}
		if (parsed.pathname.includes('notifications.html')) {
			return 'notifications';
		}
		return parsed.hostname.replace(/^www\./, '');
	} catch (e) {
		return 'open link';
	}
}

function normalizeDisplayText(text) {
	return String(text || '').replace(/↵+/g, ' ');
}

function stripSnoozeLinks(text, hideSnoozeUrl) {
	let str = String(text || '');
	if (!hideSnoozeUrl) return str;

	str = str.replace(/\bSnooze\s+https?:\/\/[^\s<>"']*snooze\.html[^\s<>"']*/gi, '');
	str = str.replace(/https?:\/\/[^\s<>"']*snooze\.html[^\s<>"']*/gi, '');
	return str;
}

function cleanEmptyParentheses(htmlOrText) {
	let str = String(htmlOrText || '');

	// Unwrap paired parentheses around detail pills so "(details)" renders cleanly as "details"
	str = str.replace(/\(\s*(<a\s+class="notif-link-pill"[^>]*>details<\/a>)\s*\)/gi, '$1');

	// Remove empty or whitespace-only parentheses (both plain and HTML-escaped)
	str = str.replace(/\(\s*\)/g, '');
	str = str.replace(/&#40;\s*&#41;|&lpar;\s*&rpar;/gi, '');

	// Remove "Snooze" if left with empty parentheses
	str = str.replace(/\bSnooze\s*\(\s*\)/gi, '');

	// Clean up stray spaces before punctuation or multiple spaces
	str = str.replace(/\s+([.,;:!?])/g, '$1');
	str = str.replace(/\s{2,}/g, ' ');
	return str.trim();
}

function formatMessageWithLinks(text, options = {}) {
	const hideSnoozeUrl = options.hideSnoozeUrl !== false;

	// Pass 1: normalize text, strip snooze URLs, and turn remaining safe URLs into pills
	let str = normalizeDisplayText(text);
	str = stripSnoozeLinks(str, hideSnoozeUrl);

	// Only match URLs preceded by start, whitespace, or '(' so units like "l/h" are never touched
	const urlRegex = /(^|[\s(])(https?:\/\/[^\s<>"']+|\/[A-Za-z0-9_./?=&%-]+)/g;
	let result = '';
	let lastIndex = 0;
	let match;

	while ((match = urlRegex.exec(str)) !== null) {
		const prefix = match[1] || '';
		let candidate = match[2];
		let trailing = '';

		const punctMatch = candidate.match(/([.,;:!?)]+)$/);
		if (punctMatch) {
			trailing = punctMatch[1];
			candidate = candidate.slice(0, -trailing.length);
		}

		result += escapeHtml(str.slice(lastIndex, match.index)) + escapeHtml(prefix);

		if (isSafeNotificationUrl(candidate)) {
			const href = escapeHtml(candidate);
			const label = escapeHtml(getLinkPillLabel(candidate));
			result += `<a class="notif-link-pill" href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
		} else {
			result += escapeHtml(candidate);
		}

		result += escapeHtml(trailing);
		lastIndex = match.index + match[0].length;
	}

	result += escapeHtml(str.slice(lastIndex));

	// Pass 2: remove any empty parentheses or leftover spacing artifacts
	return cleanEmptyParentheses(result);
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
		const allItems = data.notifications || [];

		// Keep only the latest 'down' and latest 'up' notification per meter (serial)
		const seenMeterBuckets = new Set();
		const items = allItems.filter(item => {
			const hasAlarmId = item.alarm_id !== undefined && item.alarm_id !== null && item.alarm_id !== '';
			if (!hasAlarmId) return true;

			const meterKey = item.serial ? String(item.serial) : `alarm:${item.alarm_id}`;
			const bucket = item.event_type || (Number(item.alarm_state) === 0 ? 'up' : 'down');
			const key = `${meterKey}:${bucket}`;

			if (seenMeterBuckets.has(key)) return false;
			seenMeterBuckets.add(key);

			return true;
		});

		if (!items.length) {
			list.innerHTML = '<div class="empty">No new notifications</div>';
			updateDeleteAllState();
			return;
		}

		list.innerHTML = '';
		items.forEach(item => list.appendChild(createRow(item)));

		const highlightedCard = list.querySelector('.card.highlight');
		if (highlightedCard) {
			highlightedCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
		}

		updateDeleteAllState();
	} catch (err) {
		list.innerHTML = '<div class="empty">Failed to load notifications.</div>';
		updateDeleteAllState();
	}
}

function createRow(item) {
	const repeatSec = Number(item.repeat) || 0;
	const isUp = item.event_type === 'up' || Number(item.alarm_state) === 0;
	const hasSnooze = !isUp && !!item.snooze_auth_key && repeatSec > 0;

	const row = document.createElement('div');
	row.className = 'swipe-row';

	const del = document.createElement('div');
	del.className = 'delete-action';
	del.textContent = 'Delete';
	del.onclick = () => dismissItem(item.id, row, item.alarm_id);

	const card = document.createElement('div');
	const matchesKey = highlightKey && item.snooze_auth_key &&
		String(item.snooze_auth_key).toLowerCase() === highlightKey.toLowerCase();
	const matchesAlarmId = highlightAlarmId && item.alarm_id !== undefined && item.alarm_id !== null &&
		String(item.alarm_id) === String(highlightAlarmId);
	const isHighlighted = !!(matchesKey || matchesAlarmId);
	card.className = 'card' + (isHighlighted ? ' highlight' : '');
	if (isHighlighted) {
		card.dataset.highlighted = '1';
	}

	// Calculate per-alarm minSnoozeSec and initial snooze value (mirrors snooze.html)
	const minSnoozeSec = repeatSec > 0 ? repeatSec : 60;
	let snoozeVal = Number(item.snooze) || 0;
	let isDefault = false;

	if (snoozeVal === 0 && Number(item.default_snooze) > 0) {
		snoozeVal = Number(item.default_snooze);
		isDefault = true;
	}
	if (snoozeVal < minSnoozeSec) {
		snoozeVal = minSnoozeSec;
	}
	const initialSnooze = snapToFormatted(snoozeVal);
	const initialSliderPos = secondsToSlider(initialSnooze, minSnoozeSec);
	const initialLabel = isDefault
		? `${humanDuration(initialSnooze)} (slide to set)`
		: humanDuration(initialSnooze);

	const snoozePanel = hasSnooze ? `
		<div class="snooze-panel${isDefault ? ' default-state' : ''}">
			<div class="snooze-header">
				<span>Snooze</span>
				<span class="snooze-label">${escapeHtml(initialLabel)}</span>
			</div>
			<div class="snooze-controls">
				<input type="range" class="snooze-slider" min="0" max="100" step="1" value="${initialSliderPos}">
			</div>
		</div>
	` : '';

	card.innerHTML = `
		<div class="card-top">
			<div class="title">${escapeHtml(normalizeDisplayText(item.title || 'Notification'))}</div>
			<div class="card-meta">
				<div class="time">${escapeHtml(item.time_str || '')}</div>
				<button type="button" class="card-delete-btn" aria-label="Delete notification" title="Delete">&times;</button>
			</div>
		</div>
		<div class="body">${formatMessageWithLinks(item.message || '', { hideSnoozeUrl: hasSnooze })}</div>
		${snoozePanel}
		<div class="status"></div>
	`;

	const cardDeleteBtn = card.querySelector('.card-delete-btn');
	if (cardDeleteBtn) {
		cardDeleteBtn.addEventListener('click', () => dismissItem(item.id, row, item.alarm_id));
	}

	if (hasSnooze) {
		const panel = card.querySelector('.snooze-panel');
		const slider = card.querySelector('.snooze-slider');
		const label = card.querySelector('.snooze-label');

		slider.addEventListener('input', () => {
			let seconds = sliderToSeconds(parseInt(slider.value, 10), minSnoozeSec);
			seconds = snapToFormatted(seconds);
			label.textContent = humanDuration(seconds);
		});

		slider.addEventListener('change', () => {
			let seconds = sliderToSeconds(parseInt(slider.value, 10), minSnoozeSec);
			seconds = snapToFormatted(seconds);

			label.textContent = humanDuration(seconds);
			snoozeAlarm(item.snooze_auth_key, seconds, card);
			slider.value = secondsToSlider(seconds, minSnoozeSec);

			if (isDefault) {
				isDefault = false;
				panel.classList.remove('default-state');
			}

			if (navigator.vibrate) navigator.vibrate(20);
		});
	}

	attachSwipe(row, card, () => dismissItem(item.id, row, item.alarm_id));

	row.appendChild(del);
	row.appendChild(card);
	return row;
}

async function snoozeAlarm(authKey, seconds, card) {
	const status = card.querySelector('.status');
	try {
		const res = await fetch(`/api/snooze/${encodeURIComponent(authKey)}/${encodeURIComponent(seconds)}`);
		const data = await res.json();
		if (data.authorized) {
			status.textContent = `Snoozed for ${data.alarm.snooze_human || humanDuration(seconds)}.`;
		} else {
			status.textContent = data.error || 'Could not snooze this alarm.';
		}
	} catch (e) {
		status.textContent = 'Network error while snoozing.';
	}
}

async function dismissItem(id, row, alarmId) {
	row.style.opacity = '0';
	setTimeout(() => {
		row.remove();
		const list = document.getElementById('list');
		if (!list.querySelector('.swipe-row')) {
			list.innerHTML = '<div class="empty">No new notifications</div>';
		}
		updateDeleteAllState();
	}, 200);

	const payload = { id: Number(id) };
	if (alarmId !== undefined && alarmId !== null && alarmId !== '') {
		payload.alarm_id = Number(alarmId);
	}

	await fetch('/api/notifications', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		credentials: 'include',
		body: JSON.stringify(payload)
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

function attachSwipe(row, card, onFullSwipe) {
	let startX = 0;
	let currentX = 0;
	let dragging = false;
	let snapBackTimer = null;

	card.addEventListener('touchstart', e => {
		if (e.target.closest('input[type="range"], button, a')) return;
		if (snapBackTimer) {
			clearTimeout(snapBackTimer);
			snapBackTimer = null;
		}
		startX = e.touches[0].clientX;
		dragging = true;
		card.style.transition = 'none';
	}, { passive: true });

	card.addEventListener('touchmove', e => {
		if (!dragging) return;
		const dx = e.touches[0].clientX - startX;
		if (dx < 0) {
			row.classList.add('swiping');
			currentX = Math.max(dx, -160);
			card.style.transform = `translateX(${currentX}px)`;
		} else {
			currentX = 0;
			card.style.transform = 'translateX(0)';
			row.classList.remove('swiping');
		}
	}, { passive: true });

	card.addEventListener('touchend', () => {
		if (!dragging) return;
		dragging = false;
		card.style.transition = 'transform 0.2s ease';
		if (currentX < -130) {
			row.classList.add('swiping');
			card.style.transform = 'translateX(-100%)';
			onFullSwipe();
		} else if (currentX < -45) {
			row.classList.add('swiping');
			card.style.transform = 'translateX(-92px)';
		} else {
			card.style.transform = 'translateX(0)';
			snapBackTimer = setTimeout(() => {
				row.classList.remove('swiping');
				snapBackTimer = null;
			}, 200);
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
