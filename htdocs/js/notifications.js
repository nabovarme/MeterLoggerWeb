const params = new URLSearchParams(window.location.search);
const highlightKey = params.get('key') || '';
const highlightAlarmId = params.get('alarm_id') || '';
const highlightNotifId = params.get('id') || '';
const isEmbedded = params.get('embed') === '1';
const MAX_SNOOZE_SEC = 31536000; // 1 year
const NOTICE_MS = 3800;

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

// UI-level fallback: strip snooze/detail URLs with matching brackets/parens and turn <...> URLs into pills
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
		const allItems = data.notifications || [];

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

		const visibleIds = new Set(items.map(item => String(item.id)));

		if (!items.length) {
			list.innerHTML = '<div class="empty">No new notifications</div>';
			updateDeleteAllState();
		} else {
			list.innerHTML = '';
			items.forEach(item => list.appendChild(createRow(item)));

			const highlightedCard = list.querySelector('.card.highlight');
			if (highlightedCard) {
				highlightedCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
			}

			updateDeleteAllState();
		}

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

function createRow(item) {
	const repeatSec = Number(item.repeat) || 0;
	const isUp = item.event_type === 'up' || Number(item.alarm_state) === 0;
	const hasSnooze = !isUp && !!item.snooze_auth_key && repeatSec > 0;
	const hasAlarmId = item.alarm_id !== undefined && item.alarm_id !== null && item.alarm_id !== '';

	const row = document.createElement('div');
	row.className = 'swipe-row';

	const editAction = hasAlarmId ? document.createElement('div') : null;
	if (editAction) {
		editAction.className = 'edit-action';
		editAction.textContent = 'Edit alarm';
		editAction.onclick = (e) => {
			e.stopPropagation();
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
		};
	}

	const del = document.createElement('div');
	del.className = 'delete-action';
	del.textContent = 'Delete';
	del.onclick = (e) => {
		e.stopPropagation();
		dismissItem(item.id, row, item.alarm_id);
	};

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

	card.innerHTML = `
		<div class="card-top">
			<div class="title">${formattedTitle}</div>
			<div class="card-meta">
				<div class="time">${escapeHtml(item.time_str || '')}</div>
				<button type="button" class="card-delete-btn" aria-label="Delete notification" title="Delete">&times;</button>
			</div>
		</div>
		<div class="body">${formattedBody}</div>
		${detailPill}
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

	attachSwipe(row, card, () => dismissItem(item.id, row, item.alarm_id), { canEdit: hasAlarmId });
	if (editAction) row.appendChild(editAction);
	row.appendChild(del);
	row.appendChild(card);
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

function attachSwipe(row, card, onFullSwipe, options = {}) {
	const canEdit = Boolean(options.canEdit);
	const drawerWidth = 104;
	let startX = 0;
	let currentX = 0;
	let dragging = false;
	let dragMode = null; // 'touch' | 'mouse' | null
	let activePointerId = null;
	let suppressClick = false;
	let snapBackTimer = null;
	let commitPending = false;
	let sliderDragging = false;
	let sliderCooldownUntil = 0;

	const setDrawerState = (dir) => {
		row.classList.toggle('swiping', dir !== 'none');
		row.classList.toggle('swipe-left', dir === 'left');
		row.classList.toggle('swipe-right', dir === 'right');
	};

	const resetDrawer = () => {
		if (snapBackTimer) {
			clearTimeout(snapBackTimer);
			snapBackTimer = null;
		}
		card.style.transition = 'transform 0.15s ease';
		card.style.transform = 'translateX(0)';
		setDrawerState('none');
	};

	const isInteractiveTarget = (target) =>
		Boolean(target && target.closest('.snooze-panel, .snooze-slider, input[type="range"], button, a'));

	const markSliderStart = () => {
		sliderDragging = true;
		dragging = false;
		dragMode = null;
		activePointerId = null;
		currentX = 0;
		resetDrawer();
	};

	const markSliderRelease = () => {
		sliderDragging = false;
		sliderCooldownUntil = Date.now() + 250;
	};

	const slider = card.querySelector('.snooze-slider');
	if (slider) {
		slider.addEventListener('pointerdown', markSliderStart, { passive: true });
		slider.addEventListener('pointerup', markSliderRelease, { passive: true });
		slider.addEventListener('pointercancel', markSliderRelease, { passive: true });
		slider.addEventListener('touchstart', markSliderStart, { passive: true });
		slider.addEventListener('touchend', markSliderRelease, { passive: true });
		slider.addEventListener('touchcancel', markSliderRelease, { passive: true });
		slider.addEventListener('change', markSliderRelease, { passive: true });
	}

	const applyDragOffset = (dx) => {
		if (dx < 0) {
			currentX = Math.max(dx, -160);
			setDrawerState('left');
			card.style.transform = `translateX(${currentX}px)`;
		} else if (dx > 0 && canEdit) {
			currentX = Math.min(dx, 140);
			setDrawerState('right');
			card.style.transform = `translateX(${currentX}px)`;
		} else {
			currentX = 0;
			card.style.transform = 'translateX(0)';
			setDrawerState('none');
		}
	};

	const finishDrag = (allowFullSwipeDelete) => {
		if (commitPending || sliderDragging) {
			currentX = 0;
			return;
		}

		if (allowFullSwipeDelete && currentX < -130) {
			commitDelete();
		} else if (currentX < -45) {
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = `translateX(-${drawerWidth}px)`;
			setDrawerState('left');
		} else if (canEdit && currentX > 45) {
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = `translateX(${drawerWidth}px)`;
			setDrawerState('right');
		} else {
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = 'translateX(0)';
			snapBackTimer = setTimeout(() => {
				setDrawerState('none');
				snapBackTimer = null;
			}, 200);
		}
		currentX = 0;
	};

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

	// Touch swipe (mobile/tablet)
	card.addEventListener('touchstart', e => {
		if (commitPending || sliderDragging || Date.now() < sliderCooldownUntil) return;
		if (isInteractiveTarget(e.target)) return;
		if (snapBackTimer) {
			clearTimeout(snapBackTimer);
			snapBackTimer = null;
		}
		startX = e.touches[0].clientX;
		currentX = 0;
		dragging = true;
		dragMode = 'touch';
		card.style.transition = 'none';
	}, { passive: true });

	card.addEventListener('touchmove', e => {
		if (!dragging || dragMode !== 'touch' || commitPending || sliderDragging) return;
		applyDragOffset(e.touches[0].clientX - startX);
	}, { passive: true });

	card.addEventListener('touchend', () => {
		if (!dragging || dragMode !== 'touch') return;
		dragging = false;
		dragMode = null;
		finishDrag(true);
	});

	// Mouse drag swipe (non-touch desktop)
	card.addEventListener('pointerdown', e => {
		if (e.pointerType !== 'mouse' || e.button !== 0) return;
		if (commitPending || sliderDragging || Date.now() < sliderCooldownUntil) return;
		if (isInteractiveTarget(e.target)) return;
		if (snapBackTimer) {
			clearTimeout(snapBackTimer);
			snapBackTimer = null;
		}
		startX = e.clientX;
		currentX = 0;
		dragging = true;
		dragMode = 'mouse';
		activePointerId = e.pointerId;
		suppressClick = false;
		card.style.transition = 'none';
		try {
			card.setPointerCapture(e.pointerId);
		} catch (err) {
			// Ignore if capture is unsupported
		}
	});

	card.addEventListener('pointermove', e => {
		if (!dragging || dragMode !== 'mouse' || e.pointerId !== activePointerId) return;
		if (commitPending || sliderDragging) return;
		const dx = e.clientX - startX;
		if (Math.abs(dx) > 6) suppressClick = true;
		applyDragOffset(dx);
	});

	const endMouseDrag = (e) => {
		if (!dragging || dragMode !== 'mouse') return;
		if (e && activePointerId !== null && e.pointerId !== activePointerId) return;
		dragging = false;
		dragMode = null;
		if (activePointerId !== null) {
			try {
				card.releasePointerCapture(activePointerId);
			} catch (err) {
				// Ignore
			}
			activePointerId = null;
		}
		finishDrag(false);
		if (suppressClick) {
			setTimeout(() => { suppressClick = false; }, 0);
		}
	};

	card.addEventListener('pointerup', endMouseDrag);
	card.addEventListener('pointercancel', endMouseDrag);

	card.addEventListener('click', e => {
		if (!suppressClick) return;
		e.preventDefault();
		e.stopPropagation();
		suppressClick = false;
	}, true);

	// Trackpad / horizontal-wheel swipe (macOS Safari & precision touchpads)
	let wheelOffset = 0;
	let wheelSettleTimer = null;

	const settleWheelSwipe = () => {
		wheelSettleTimer = null;
		if (commitPending || sliderDragging) return;

		if (wheelOffset < -45) {
			wheelOffset = -drawerWidth;
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = `translateX(${wheelOffset}px)`;
			setDrawerState('left');
		} else if (canEdit && wheelOffset > 45) {
			wheelOffset = drawerWidth;
			card.style.transition = 'transform 0.2s ease';
			card.style.transform = `translateX(${wheelOffset}px)`;
			setDrawerState('right');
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

	row.addEventListener('wheel', e => {
		if (commitPending || sliderDragging || Date.now() < sliderCooldownUntil) return;
		if (isInteractiveTarget(e.target)) return;

		const absX = Math.abs(e.deltaX);
		const absY = Math.abs(e.deltaY);
		if (absX < 4 || absX <= absY) return;

		document.body.classList.add('swipe-enabled');
		e.preventDefault();

		if (wheelSettleTimer) {
			clearTimeout(wheelSettleTimer);
			wheelSettleTimer = null;
		}

		const multiplier = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? 120 : 1);
		const deltaX = e.deltaX * multiplier;
		const minOffset = -160;
		const maxOffset = canEdit ? 140 : 0;

		card.style.transition = 'none';
		wheelOffset = Math.min(maxOffset, Math.max(wheelOffset - deltaX, minOffset));

		if (wheelOffset < 0) {
			setDrawerState('left');
			card.style.transform = `translateX(${wheelOffset}px)`;
		} else if (wheelOffset > 0 && canEdit) {
			setDrawerState('right');
			card.style.transform = `translateX(${wheelOffset}px)`;
		} else {
			card.style.transform = 'translateX(0)';
			setDrawerState('none');
		}

		wheelSettleTimer = setTimeout(settleWheelSwipe, 260);
	}, { passive: false });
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

syncSwipeCapabilityClass();
loadNotifications();
