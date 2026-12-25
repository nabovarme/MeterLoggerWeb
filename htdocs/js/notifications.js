const params = new URLSearchParams(window.location.search);
const highlightKey = params.get('key') || '';
const highlightAlarmId = params.get('alarm_id') || '';
const highlightNotifId = params.get('id') || '';
const isEmbedded = params.get('embed') === '1';
const MAX_SNOOZE_SEC = 31536000; // 1 year
const NOTICE_MS = 3800;

const rowDrawerControllers = new WeakMap();
let latestFetchedItems = [];
const expandedBucketKeys = new Set();

function closeAllDrawers(exceptRow = null) {
	document.querySelectorAll('#list .swipe-row.swipe-left, #list .swipe-row.swipe-right, #list .swipe-row.swiping').forEach(row => {
		if (exceptRow && row === exceptRow) return;
		const ctrl = rowDrawerControllers.get(row);
		if (ctrl) {
			ctrl.close();
		} else {
			row.classList.remove('swiping', 'swipe-left', 'swipe-right');
			const card = row.querySelector('.card');
			if (card) {
				card.style.transition = 'transform 0.2s ease';
				card.style.transform = 'translateX(0)';
			}
			row.querySelectorAll('.edit-action, .history-action, .delete-action').forEach(btn => {
				btn.dataset.armed = '0';
			});
		}
	});
}

function closeNotifications() {
	if (isEmbedded && window.parent !== window) {
		window.parent.postMessage('close-notifications', '*');
	} else if (window.history.length > 1) {
		window.history.back();
	} else {
		window.location.href = '/index.html';
	}
}

function clearDeepLinkParams() {
	const url = new URL(window.location.href);
	if (url.searchParams.has('alarm_id') || url.searchParams.has('key') || url.searchParams.has('id')) {
		url.searchParams.delete('alarm_id');
		url.searchParams.delete('key');
		url.searchParams.delete('id');
		window.history.replaceState({}, '', url.pathname + (url.search || '') + url.hash);
	}
}

function dismissDeletedAlarmNotice() {
	const el = document.getElementById('deleted-alarm-notice');
	if (!el || el.classList.contains('hidden') || el.classList.contains('is-leaving')) return;
	window.clearTimeout(el._timer);
	el.classList.remove('is-animating');
	el.classList.add('is-leaving');
	let done = false;
	const onDone = () => {
		if (done) return;
		done = true;
		window.clearTimeout(fallbackTimer);
		el.classList.add('hidden');
		el.classList.remove('is-leaving');
	};
	const fallbackTimer = window.setTimeout(onDone, 450);
	el.addEventListener('transitionend', onDone, { once: true });
}

function showDeletedAlarmNotice(message = 'That alarm was already deleted') {
	const el = document.getElementById('deleted-alarm-notice');
	const textEl = document.getElementById('deleted-alarm-text');
	const bar = el ? el.querySelector('.deleted-notice-progress') : null;
	if (!el || !textEl) return;

	textEl.textContent = message;
	el.style.setProperty('--notice-duration', `${NOTICE_MS}ms`);
	el.classList.remove('hidden', 'is-leaving', 'is-animating');
	if (bar) {
		bar.style.transition = 'none';
		bar.style.transform = 'scaleX(1)';
		void bar.offsetWidth;
		bar.style.transition = '';
	}
	void el.offsetWidth;
	el.classList.add('is-animating');

	window.clearTimeout(el._timer);
	el._timer = window.setTimeout(dismissDeletedAlarmNotice, NOTICE_MS);
}

function supportsSwipeToDelete() {
	const hasTouch = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
	const coarsePointer = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
	const finePointer = window.matchMedia && window.matchMedia('(pointer: fine)').matches;
	return Boolean(hasTouch || coarsePointer || finePointer);
}

function syncSwipeCapabilityClass() {
	if (!document.body) return;
	document.body.classList.toggle('swipe-enabled', supportsSwipeToDelete());
}

function humanDuration(seconds) {
	if (seconds === undefined || seconds === null) return '';
	if (seconds >= 31536000) return '1 year';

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

function snapToFormatted(seconds) {
	if (seconds < 3600) return Math.round(seconds / 60) * 60;
	if (seconds < 86400) return Math.round(seconds / 3600) * 3600;
	if (seconds < 604800) return Math.round(seconds / 86400) * 86400;
	if (seconds < 2678400) return Math.round(seconds / 604800) * 604800;
	if (seconds < 31536000) return Math.round(seconds / 2678400) * 2678400;
	return Math.round(seconds / 31536000) * 31536000;
}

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
		if (parsed.pathname.includes('alarms_detail.epl') || parsed.pathname.includes('alarms_detail.html')) return 'settings';
		if (parsed.pathname.includes('detail.epl')) return 'details';
		if (parsed.pathname.includes('snooze.html')) return 'snooze';
		if (parsed.pathname.includes('notifications.html')) return 'notifications';
		return parsed.hostname.replace(/^www\./, '');
	} catch (e) {
		return 'open link';
	}
}

function renderLinkPill(url) {
	if (!url || !isSafeNotificationUrl(url)) return '';
	const href = escapeHtml(url);
	const label = escapeHtml(getLinkPillLabel(url));
	return `<a class="notif-link-pill" href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

function normalizeDisplayText(text) {
	return String(text || '').replace(/↵+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

// UI-level fallback: strip <snooze.html> links when slider is active and turn <...> URLs into pills
function formatMessageWithLinks(text, options = {}) {
	const hideSnoozeUrl = options.hideSnoozeUrl !== false;
	let str = normalizeDisplayText(text);

	if (hideSnoozeUrl) {
		str = str.replace(/\s*\bSnooze\s*<?https?:\/\/\S*snooze\.html\S*>?/gi, '');
		str = str.replace(/\s*<?https?:\/\/\S*snooze\.html\S*>?/gi, '');
	}

	str = str.replace(/\s*\(\s*<?https?:\/\/\S*(?:alarms_detail\.epl|alarms_detail\.html|detail\.epl)\S*>?\s*\)/gi, '');
	str = str.replace(/\s*<?https?:\/\/\S*(?:alarms_detail\.epl|alarms_detail\.html|detail\.epl)\S*>?/gi, '');
	str = str.replace(/\?serial=[A-Za-z0-9_-]+\)?(\?[A-Za-z0-9_-]+)?/gi, '');

	const urlRegex = /<(https?:\/\/[^>]+|\/[A-Za-z0-9_./?=&%-]+)>/g;
	let result = '';
	let lastIndex = 0;
	let match;

	while ((match = urlRegex.exec(str)) !== null) {
		const candidate = match[1].trim();
		result += escapeHtml(str.slice(lastIndex, match.index));
		result += renderLinkPill(candidate) || escapeHtml(match[0]);
		lastIndex = match.index + match[0].length;
	}

	result += escapeHtml(str.slice(lastIndex));
	result = result.replace(/\(\s*\)|\bSnooze\s*\(\s*\)/gi, '');
	return result.replace(/\s+([.,;:!?])/g, '$1').replace(/\s{2,}/g, ' ').trim();
}

function getMeterBucketKey(item) {
	const hasAlarmId = item.alarm_id !== undefined && item.alarm_id !== null && item.alarm_id !== '';
	if (!hasAlarmId) return `single:${item.id}`;
	const meterKey = item.serial ? String(item.serial) : `alarm:${item.alarm_id}`;
	const bucket = item.event_type || (Number(item.alarm_state) === 0 ? 'up' : 'down');
	return `${meterKey}:${bucket}`;
}

function buildGroupedItems(allItems) {
	const groups = new Map();
	for (const item of allItems) {
		const key = getMeterBucketKey(item);
		if (!groups.has(key)) {
			groups.set(key, { key, latest: item, items: [item] });
		} else {
			groups.get(key).items.push(item);
		}
	}

	return Array.from(groups.values()).map(group => ({
		...group.latest,
		_bucketKey: group.key,
		_bucketCount: group.items.length,
		_hiddenCount: Math.max(0, group.items.length - 1),
		_bucketIds: group.items.map(x => Number(x.id)).filter(Boolean),
		_olderItems: group.items.slice(1)
	}));
}

function bindActionTap(el, handler) {
	if (!el) return;
	let lastHandled = 0;
	let touchStartX = 0;
	let touchStartY = 0;
	let touchMoved = false;

	const onTouchStart = (e) => {
		if (!e.touches || !e.touches.length) return;
		touchStartX = e.touches[0].clientX;
		touchStartY = e.touches[0].clientY;
		touchMoved = false;
	};

	const onTouchMove = (e) => {
		if (!e.touches || !e.touches.length) return;
		if (
			Math.abs(e.touches[0].clientX - touchStartX) > 10 ||
			Math.abs(e.touches[0].clientY - touchStartY) > 10
		) {
			touchMoved = true;
		}
	};

	const run = (e) => {
		if (e.type === 'touchend' && touchMoved) return;

		const now = Date.now();
		if (now - lastHandled < 350) return;

		const row = el.closest('.swipe-row');
		const isOpenForSide = el.classList.contains('edit-action') || el.classList.contains('history-action')
			? Boolean(row && row.classList.contains('swipe-right'))
			: Boolean(row && row.classList.contains('swipe-left'));

		if (el.dataset.armed !== '1' && !isOpenForSide) return;

		lastHandled = now;
		e.preventDefault();
		e.stopPropagation();
		closeAllDrawers();
		handler();
	};

	el.addEventListener('touchstart', onTouchStart, { passive: true });
	el.addEventListener('touchmove', onTouchMove, { passive: true });
	el.addEventListener('touchend', run, { passive: false });
	el.addEventListener('click', run);
}

function syncRowExpansion(row, bucketKey, olderCount) {
	const isExpanded = olderCount > 0 && expandedBucketKeys.has(bucketKey);
	row.classList.toggle('is-expanded', isExpanded);

	const collapse = row.querySelector('.history-collapse');
	if (collapse) {
		collapse.setAttribute('aria-hidden', isExpanded ? 'false' : 'true');
	}

	const morePill = row.querySelector('.more-count-pill');
	if (morePill) {
		morePill.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
		morePill.textContent = isExpanded ? 'Hide older' : `+${olderCount} more`;
	}

	const historyAction = row.querySelector('.history-action');
	if (historyAction) {
		historyAction.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
		historyAction.textContent = isExpanded ? 'Hide all' : 'Show all';
	}
}

function toggleBucketAccordion(row, bucketKey, olderCount) {
	if (olderCount <= 0) return;
	if (expandedBucketKeys.has(bucketKey)) {
		expandedBucketKeys.delete(bucketKey);
	} else {
		expandedBucketKeys.add(bucketKey);
	}
	syncRowExpansion(row, bucketKey, olderCount);
}

function renderNotificationsList() {
	const list = document.getElementById('list');
	if (!list) return;

	const items = buildGroupedItems(latestFetchedItems);
	const activeKeys = new Set(items.map(i => i._bucketKey));
	for (const key of Array.from(expandedBucketKeys)) {
		if (!activeKeys.has(key)) expandedBucketKeys.delete(key);
	}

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
}

async function loadNotifications() {
	const list = document.getElementById('list');
	try {
		const query = new URLSearchParams();
		if (highlightAlarmId) query.set('alarm_id', highlightAlarmId);
		if (highlightNotifId) query.set('id', highlightNotifId);
		const apiUrl = query.toString() ? `/api/notifications?${query.toString()}` : '/api/notifications';

		const res = await fetch(apiUrl, { credentials: 'include', cache: 'no-store' });
		if (res.status === 403) {
			list.innerHTML = '<div class="empty">You are not logged in.</div>';
			updateDeleteAllState();
			return;
		}
		const data = await res.json();
		latestFetchedItems = data.notifications || [];

		const visibleIds = new Set(latestFetchedItems.map(item => String(item.id)));
		renderNotificationsList();

		const hasDeepLinkTarget = Boolean(highlightAlarmId || highlightNotifId);
		const clickedIdPresent = Boolean(highlightNotifId && visibleIds.has(String(highlightNotifId)));

		if (hasDeepLinkTarget && data.alarm_not_found) {
			showDeletedAlarmNotice('That alarm was already deleted');
			clearDeepLinkParams();
		} else if (highlightNotifId && data.notification_not_found) {
			showDeletedAlarmNotice('That notification was already dismissed');
			clearDeepLinkParams();
		} else if (highlightNotifId && !clickedIdPresent && !data.notification_not_found) {
			showDeletedAlarmNotice('Showing the latest notification for this alarm');
			clearDeepLinkParams();
		}
	} catch (err) {
		list.innerHTML = '<div class="empty">Failed to load notifications.</div>';
		updateDeleteAllState();
	}
}

function createHistoryRow(olderItem, bucketKey, parentRow) {
	const entry = document.createElement('div');
	entry.className = 'history-item';
	entry.dataset.id = String(olderItem.id);

	const bodyHtml = formatMessageWithLinks(olderItem.message || olderItem.title || '', { hideSnoozeUrl: true });
	entry.innerHTML = `
		<div class="history-item-main">
			<div class="history-item-time">${escapeHtml(olderItem.time_str || '')}</div>
			<div class="history-item-body">${bodyHtml}</div>
		</div>
		<button type="button" class="history-item-delete" aria-label="Delete notification" title="Delete">&times;</button>
	`;

	const delBtn = entry.querySelector('.history-item-delete');
	if (delBtn) {
		delBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			dismissSingleHistoryItem(olderItem.id, olderItem.alarm_id, bucketKey, parentRow, entry);
		});
	}

	return entry;
}

function createRow(item) {
	const repeatSec = Number(item.repeat) || 0;
	const isUp = item.event_type === 'up' || Number(item.alarm_state) === 0;
	const hasSnooze = !isUp && !!item.snooze_auth_key && repeatSec > 0;
	const hasAlarmId = item.alarm_id !== undefined && item.alarm_id !== null && item.alarm_id !== '';
	const olderItems = item._olderItems || [];
	const hasHistory = olderItems.length > 0;
	const bucketKey = item._bucketKey || getMeterBucketKey(item);
	const hasRightActions = hasAlarmId || hasHistory;

	const row = document.createElement('div');
	row.className = 'swipe-row' + (hasHistory ? ' has-history' : '');
	row.dataset.bucketKey = bucketKey;

	const rightActions = hasRightActions ? document.createElement('div') : null;
	if (rightActions) {
		rightActions.className = 'right-actions';

		if (hasAlarmId) {
			const editAction = document.createElement('div');
			editAction.className = 'edit-action';
			editAction.textContent = 'Edit alarm';
			editAction.dataset.armed = '0';
			bindActionTap(editAction, () => {
				const targetUrl = `/alarms_detail.html?id=${encodeURIComponent(item.alarm_id)}`;
				try {
					if (window.top && window.top !== window) {
						window.top.location.href = targetUrl;
						return;
					}
				} catch (err) {
					// Fallback if cross-origin prevents accessing window.top
				}
				window.location.href = targetUrl;
			});
			rightActions.appendChild(editAction);
		}

		if (hasHistory) {
			const historyAction = document.createElement('div');
			historyAction.className = 'history-action';
			historyAction.textContent = 'Show all';
			historyAction.setAttribute('role', 'button');
			historyAction.setAttribute('aria-expanded', 'false');
			historyAction.dataset.armed = '0';
			bindActionTap(historyAction, () => {
				toggleBucketAccordion(row, bucketKey, olderItems.length);
			});
			rightActions.appendChild(historyAction);
		}
	}

	const del = document.createElement('div');
	del.className = 'delete-action';
	del.textContent = (item._bucketCount || 1) > 1 ? `Delete (${item._bucketCount})` : 'Delete';
	del.dataset.armed = '0';
	bindActionTap(del, () => {
		dismissBucket(item, row);
	});

	const card = document.createElement('div');
	const matchesKey = highlightKey && item.snooze_auth_key &&
		String(item.snooze_auth_key).toLowerCase() === highlightKey.toLowerCase();
	const matchesAlarmId = highlightAlarmId && item.alarm_id !== undefined && item.alarm_id !== null &&
		String(item.alarm_id) === String(highlightAlarmId);
	const matchesNotifId = highlightNotifId && item.id !== undefined && item.id !== null &&
		String(item.id) === String(highlightNotifId);
	const isHighlighted = !!(matchesKey || matchesAlarmId || matchesNotifId);
	card.className = 'card' + (isHighlighted ? ' highlight' : '');
	if (isHighlighted) card.dataset.highlighted = '1';

	const minSnoozeSec = repeatSec > 0 ? repeatSec : 60;
	let snoozeVal = Number(item.snooze) || 0;
	let isDefault = false;

	if (snoozeVal === 0 && Number(item.default_snooze) > 0) {
		snoozeVal = Number(item.default_snooze);
		isDefault = true;
	}
	if (snoozeVal < minSnoozeSec) snoozeVal = minSnoozeSec;

	const initialSnooze = snapToFormatted(snoozeVal);
	const initialSliderPos = secondsToSlider(initialSnooze, minSnoozeSec);
	const initialLabel = isDefault
		? `${humanDuration(initialSnooze)} (slide to set)`
		: humanDuration(initialSnooze);

	const formattedTitle = formatMessageWithLinks(item.title || 'Notification', { hideSnoozeUrl: hasSnooze });
	const formattedBody = formatMessageWithLinks(item.message || '', { hideSnoozeUrl: hasSnooze });

	let detailPill = '';
	const hasInlinePill = formattedTitle.includes('notif-link-pill') || formattedBody.includes('notif-link-pill');
	const candidateDetailUrl = item.detail_url || item.url;
	if (!hasInlinePill && candidateDetailUrl && isSafeNotificationUrl(candidateDetailUrl)) {
		try {
			const parsedUrl = new URL(candidateDetailUrl, window.location.origin);
			if (parsedUrl.pathname.includes('detail.epl') || parsedUrl.pathname.includes('alarms_detail.epl') || parsedUrl.pathname.includes('alarms_detail.html')) {
				detailPill = `<div class="card-actions">${renderLinkPill(candidateDetailUrl)}</div>`;
			}
		} catch (e) {
			// Ignore malformed URL
		}
	}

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

	const moreBadge = hasHistory
		? `<button type="button" class="more-count-pill" aria-expanded="false" title="Toggle older notifications for this meter/state">+${olderItems.length} more</button>`
		: '';

	card.innerHTML = `
		<div class="card-top">
			<div class="title">${formattedTitle}</div>
			<div class="card-meta">
				${moreBadge}
				<div class="time">${escapeHtml(item.time_str || '')}</div>
				<button type="button" class="card-delete-btn" aria-label="Delete notification" title="Delete">&times;</button>
			</div>
		</div>
		<div class="body">${formattedBody}</div>
		${detailPill}
		${snoozePanel}
		<div class="status"></div>
	`;

	const morePill = card.querySelector('.more-count-pill');
	if (morePill) {
		morePill.addEventListener('click', (e) => {
			e.stopPropagation();
			toggleBucketAccordion(row, bucketKey, olderItems.length);
		});
	}

	const cardDeleteBtn = card.querySelector('.card-delete-btn');
	if (cardDeleteBtn) {
		cardDeleteBtn.addEventListener('click', () => dismissBucket(item, row));
	}

	if (hasSnooze) {
		const panel = card.querySelector('.snooze-panel');
		const slider = card.querySelector('.snooze-slider');
		const label = card.querySelector('.snooze-label');

		slider.addEventListener('input', () => {
			const seconds = snapToFormatted(sliderToSeconds(parseInt(slider.value, 10), minSnoozeSec));
			label.textContent = humanDuration(seconds);
		});

		slider.addEventListener('change', () => {
			const seconds = snapToFormatted(sliderToSeconds(parseInt(slider.value, 10), minSnoozeSec));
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

	const collapse = document.createElement('div');
	collapse.className = 'history-collapse';
	collapse.setAttribute('aria-hidden', 'true');
	const collapseInner = document.createElement('div');
	collapseInner.className = 'history-collapse-inner';
	if (hasHistory) {
		olderItems.forEach(olderItem => {
			collapseInner.appendChild(createHistoryRow(olderItem, bucketKey, row));
		});
	}
	collapse.appendChild(collapseInner);

	attachSwipe(row, card, () => dismissBucket(item, row), {
		canEdit: hasAlarmId,
		canHistory: hasHistory
	});
	if (rightActions) row.appendChild(rightActions);
	row.appendChild(del);
	row.appendChild(card);
	row.appendChild(collapse);

	syncRowExpansion(row, bucketKey, olderItems.length);
	return row;
}

async function snoozeAlarm(authKey, seconds, card) {
	const status = card.querySelector('.status');
	try {
		const res = await fetch(`/api/snooze/${encodeURIComponent(authKey)}/${encodeURIComponent(seconds)}`);
		const data = await res.json();
		status.textContent = data.authorized
			? `Snoozed for ${data.alarm.snooze_human || humanDuration(seconds)}.`
			: (data.error || 'Could not snooze this alarm.');
	} catch (e) {
		status.textContent = 'Network error while snoozing.';
	}
}

async function dismissSingleHistoryItem(id, alarmId, bucketKey, parentRow, entryEl) {
	const idNum = Number(id);
	latestFetchedItems = latestFetchedItems.filter(x => Number(x.id) !== idNum);

	entryEl.style.opacity = '0';
	setTimeout(() => {
		entryEl.remove();
		const remaining = latestFetchedItems.filter(x => getMeterBucketKey(x) === bucketKey);
		if (remaining.length <= 1) {
			expandedBucketKeys.delete(bucketKey);
		}
		if (parentRow && parentRow.isConnected) {
			const olderCount = Math.max(0, remaining.length - 1);
			const collapse = parentRow.querySelector('.history-collapse');
			if (olderCount === 0 && collapse) {
				collapse.remove();
				parentRow.classList.remove('has-history', 'is-expanded');
				const morePill = parentRow.querySelector('.more-count-pill');
				if (morePill) morePill.remove();
				const historyAction = parentRow.querySelector('.history-action');
				if (historyAction) historyAction.remove();
			} else {
				syncRowExpansion(parentRow, bucketKey, olderCount);
			}
			const delBtn = parentRow.querySelector('.delete-action');
			if (delBtn) {
				delBtn.textContent = remaining.length > 1 ? `Delete (${remaining.length})` : 'Delete';
			}
		}
	}, 180);

	const payload = { id: idNum };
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

async function dismissBucket(item, row) {
	const bucketKey = item._bucketKey || getMeterBucketKey(item);
	const ids = (item._bucketIds && item._bucketIds.length)
		? item._bucketIds.map(Number)
		: [Number(item.id)];
	const idSet = new Set(ids);

	latestFetchedItems = latestFetchedItems.filter(x => !idSet.has(Number(x.id)));
	expandedBucketKeys.delete(bucketKey);

	row.style.opacity = '0';
	setTimeout(() => {
		row.remove();
		const list = document.getElementById('list');
		if (list && !list.querySelector('.swipe-row')) {
			list.innerHTML = '<div class="empty">No new notifications</div>';
		}
		updateDeleteAllState();
	}, 200);

	const payload = { ids };
	if (item.alarm_id !== undefined && item.alarm_id !== null && item.alarm_id !== '') {
		payload.alarm_id = Number(item.alarm_id);
	}

	const res = await fetch('/api/notifications', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		credentials: 'include',
		body: JSON.stringify(payload)
	});

	// Fallback if backend only accepts single id
	if (!res.ok && ids.length > 1) {
		for (const oneId of ids) {
			await fetch('/api/notifications', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				credentials: 'include',
				body: JSON.stringify({ id: oneId })
			});
		}
	}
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
		latestFetchedItems = [];
		expandedBucketKeys.clear();
		document.getElementById('list').innerHTML = '<div class="empty">No new notifications</div>';
		updateDeleteAllState();
	}
}

function attachSwipe(row, card, onFullSwipe, options = {}) {
	const canEdit = Boolean(options.canEdit);
	const canHistory = Boolean(options.canHistory);
	const canRightSwipe = canEdit || canHistory;
	const leftDrawerWidth = 104;
	const rightDrawerWidth = (canEdit && canHistory) ? 204 : 124;
	const maxLeftSwipe = -170;
	const maxRightSwipe = canRightSwipe ? 260 : 0;

	let startX = 0;
	let currentX = 0;
	let dragging = false;
	let snapBackTimer = null;
	let commitPending = false;
	let lastWheelTime = 0;
	let sliderDragging = false;
	let sliderCooldownUntil = 0;
	let wheelOffset = 0;
	let wheelSettleTimer = null;

	const rightActions = row.querySelector('.right-actions');
	const actionButtons = Array.from(row.querySelectorAll('.edit-action, .history-action'));
	const del = row.querySelector('.delete-action');

	const setDrawerState = (dir) => {
		actionButtons.forEach(btn => {
			btn.dataset.armed = dir === 'right' ? '1' : '0';
		});
		if (del) del.dataset.armed = dir === 'left' ? '1' : '0';
		row.classList.toggle('swiping', dir !== 'none');
		row.classList.toggle('swipe-left', dir === 'left');
		row.classList.toggle('swipe-right', dir === 'right');
	};

	const snapRightOpen = () => {
		setDrawerState('right');
		const measured = rightActions ? Math.ceil(rightActions.getBoundingClientRect().width) : rightDrawerWidth;
		const target = Math.min(maxRightSwipe, Math.max(measured || rightDrawerWidth, 104));
		wheelOffset = target;
		card.style.transition = 'transform 0.2s ease';
		card.style.transform = `translateX(${target}px)`;
	};

	const closeDrawer = () => {
		dragging = false;
		currentX = 0;
		wheelOffset = 0;
		if (snapBackTimer) {
			clearTimeout(snapBackTimer);
			snapBackTimer = null;
		}
		if (wheelSettleTimer) {
			clearTimeout(wheelSettleTimer);
			wheelSettleTimer = null;
		}
		setDrawerState('none');
		card.style.transition = 'transform 0.2s ease';
		card.style.transform = 'translateX(0)';
	};

	rowDrawerControllers.set(row, { close: closeDrawer });

	const slider = card.querySelector('.snooze-slider');
	if (slider) {
		const markSliderStart = () => {
			sliderDragging = true;
			dragging = false;
			currentX = 0;
			if (snapBackTimer) {
				clearTimeout(snapBackTimer);
				snapBackTimer = null;
			}
			card.style.transition = 'transform 0.15s ease';
			card.style.transform = 'translateX(0)';
			setDrawerState('none');
		};
		const markSliderRelease = () => {
			sliderDragging = false;
			sliderCooldownUntil = Date.now() + 250;
		};
		slider.addEventListener('pointerdown', markSliderStart, { passive: true });
		slider.addEventListener('pointerup', markSliderRelease, { passive: true });
		slider.addEventListener('pointercancel', markSliderRelease, { passive: true });
		slider.addEventListener('touchstart', markSliderStart, { passive: true });
		slider.addEventListener('touchend', markSliderRelease, { passive: true });
		slider.addEventListener('touchcancel', markSliderRelease, { passive: true });
		slider.addEventListener('change', markSliderRelease, { passive: true });
	}

	const commitDelete = () => {
		if (commitPending) return;
		commitPending = true;
		setDrawerState('none');

		let finished = false;
		const done = () => {
			if (finished) return;
			finished = true;
			clearTimeout(fallbackTimer);
			onFullSwipe();
		};

		const fallbackTimer = setTimeout(done, 260);
		card.style.transition = 'transform 0.2s ease';
		row.classList.add('swiping', 'swipe-left');
		card.style.transform = 'translateX(-100%)';
		card.addEventListener('transitionend', done, { once: true });
	};

	card.addEventListener('touchstart', e => {
		if (commitPending || sliderDragging || Date.now() < sliderCooldownUntil) return;
		if (e.target.closest('input[type="range"], button, a')) return;
		closeAllDrawers(row);
		if (snapBackTimer) {
			clearTimeout(snapBackTimer);
			snapBackTimer = null;
		}
		startX = e.touches[0].clientX;
		currentX = 0;
		dragging = true;
		card.style.transition = 'none';
	}, { passive: true });

	card.addEventListener('touchmove', e => {
		if (!dragging || commitPending || sliderDragging) return;
		const dx = e.touches[0].clientX - startX;
		if (dx < 0) {
			actionButtons.forEach(btn => { btn.dataset.armed = '0'; });
			if (del) del.dataset.armed = '0';
			currentX = Math.max(dx, maxLeftSwipe);
			setDrawerState('left');
			card.style.transform = `translateX(${currentX}px)`;
		} else if (dx > 0 && canRightSwipe) {
			actionButtons.forEach(btn => { btn.dataset.armed = '0'; });
			if (del) del.dataset.armed = '0';
			currentX = Math.min(dx, maxRightSwipe);
			setDrawerState('right');
			card.style.transform = `translateX(${currentX}px)`;
		} else {
			currentX = 0;
			card.style.transform = 'translateX(0)';
			setDrawerState('none');
		}
	}, { passive: true });

	card.addEventListener('touchend', () => {
		if (!dragging) return;
		dragging = false;
		if (commitPending || sliderDragging) return;

		if (currentX < -135) {
			commitDelete();
		} else if (currentX < -45) {
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = `translateX(-${leftDrawerWidth}px)`;
			setDrawerState('left');
		} else if (canRightSwipe && currentX > 45) {
			snapRightOpen();
		} else {
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = 'translateX(0)';
			snapBackTimer = setTimeout(() => {
				setDrawerState('none');
				snapBackTimer = null;
			}, 200);
		}
		currentX = 0;
	});

	// Trackpad / horizontal-wheel swipe (macOS Safari & precision touchpads)
	const settleWheelSwipe = () => {
		wheelSettleTimer = null;
		if (commitPending || sliderDragging) return;

		if (wheelOffset < -45) {
			wheelOffset = -leftDrawerWidth;
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = `translateX(${wheelOffset}px)`;
			setDrawerState('left');
		} else if (canRightSwipe && wheelOffset > 45) {
			snapRightOpen();
		} else {
			wheelOffset = 0;
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = 'translateX(0)';
			snapBackTimer = setTimeout(() => {
				setDrawerState('none');
				snapBackTimer = null;
			}, 200);
		}
	};

	const handleWheel = e => {
		if (commitPending || sliderDragging || Date.now() < sliderCooldownUntil) return;
		if (e.target.closest('input[type="range"], button, a')) return;

		const absX = Math.abs(e.deltaX);
		const absY = Math.abs(e.deltaY);
		if (absX < 4 || absX <= absY) return;

		closeAllDrawers(row);
		document.body.classList.add('swipe-enabled');
		e.preventDefault();
		e.stopPropagation();
		lastWheelTime = Date.now();

		if (wheelSettleTimer) {
			clearTimeout(wheelSettleTimer);
			wheelSettleTimer = null;
		}
		actionButtons.forEach(btn => { btn.dataset.armed = '0'; });
		if (del) del.dataset.armed = '0';

		const multiplier = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? 120 : 1);
		const deltaX = e.deltaX * multiplier;

		card.style.transition = 'none';
		wheelOffset = Math.min(maxRightSwipe, Math.max(wheelOffset - deltaX, maxLeftSwipe));

		if (wheelOffset < 0) {
			setDrawerState('left');
			card.style.transform = `translateX(${wheelOffset}px)`;
		} else if (wheelOffset > 0 && canRightSwipe) {
			setDrawerState('right');
			card.style.transform = `translateX(${wheelOffset}px)`;
		} else {
			card.style.transform = 'translateX(0)';
			setDrawerState('none');
		}

		wheelSettleTimer = setTimeout(settleWheelSwipe, 260);
	};

	row.addEventListener('wheel', handleWheel, { passive: false });
	card.addEventListener('wheel', handleWheel, { passive: false });

	window.addEventListener('scroll', () => {
		if (!wheelSettleTimer) return;
		clearTimeout(wheelSettleTimer);
		wheelSettleTimer = null;
		wheelOffset = 0;
		card.style.transition = 'transform 0.15s ease';
		card.style.transform = 'translateX(0)';
		setDrawerState('none');
	}, { passive: true });

	if (del) {
		del.addEventListener('pointerdown', e => {
			if (Date.now() - lastWheelTime < 80) {
				e.preventDefault();
			}
		});
	}
	actionButtons.forEach(btn => {
		btn.addEventListener('pointerdown', e => {
			if (Date.now() - lastWheelTime < 80) {
				e.preventDefault();
			}
		});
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

document.addEventListener('click', (e) => {
	if (e.target.closest('.edit-action, .history-action, .delete-action')) return;
	closeAllDrawers();
});

document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape') {
		closeAllDrawers();
	}
});

const noticeCloseBtn = document.getElementById('deleted-alarm-close');
if (noticeCloseBtn) {
	noticeCloseBtn.addEventListener('click', dismissDeletedAlarmNotice);
}

syncSwipeCapabilityClass();
loadNotifications();
