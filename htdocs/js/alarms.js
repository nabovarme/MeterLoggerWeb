let allAlarmsData = []; // global, preserved
let allMetersList = []; // available serials from /api/meters
let alarmTemplates = [];
let currentLinkIndex = -1; // index for keyboard navigation
let overlayMode = 'create'; // 'create' | 'edit'
let currentOverlayAlarm = null;
let closeTimer = null;

const SCROLL_KEY = 'alarms_scroll';

if ('scrollRestoration' in history) {
	history.scrollRestoration = 'manual';
}

function secToHHMM(sec) {
	if (sec === null || sec === undefined || sec === '') return '';
	const s = Number(sec);
	if (isNaN(s)) return '';
	return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
}

function formatEpochLocal(epochSec, timeZone) {
	const opts = {
		day: '2-digit',
		month: '2-digit',
		year: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hour12: false
	};
	if (timeZone) {
		try {
			return new Intl.DateTimeFormat('da-DK', { ...opts, timeZone }).format(new Date(epochSec * 1000));
		} catch (e) {
			// Fallback to browser timezone if IANA name is invalid
		}
	}
	return new Date(epochSec * 1000).toLocaleString('da-DK', opts);
}

function getNextActiveWindowStartEpoch(nowSec, fromSec, toSec, timeZone) {
	if (fromSec === null || fromSec === undefined || fromSec === '' ||
		toSec === null || toSec === undefined || toSec === '') {
		return null;
	}
	const from = Number(fromSec);
	const to = Number(toSec);
	if (Number.isNaN(from) || Number.isNaN(to)) return null;

	const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
	const partsFormatter = new Intl.DateTimeFormat('en-CA', {
		timeZone: tz,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12: false
	});

	const getParts = (epoch) => {
		const map = {};
		for (const p of partsFormatter.formatToParts(new Date(epoch * 1000))) {
			if (p.type !== 'literal') map[p.type] = Number(p.value);
		}
		return map;
	};

	const nowParts = getParts(nowSec);
	const nowDaySec = nowParts.hour * 3600 + nowParts.minute * 60 + nowParts.second;

	const isInWindow = (daySec) => (from <= to)
		? (daySec >= from && daySec <= to)
		: (daySec >= from || daySec <= to);

	if (isInWindow(nowDaySec)) return nowSec;

	const baseMinute = nowSec - (nowSec % 60);
	for (let step = 1; step <= 1440; step++) {
		const candidate = baseMinute + step * 60;
		const p = getParts(candidate);
		const daySec = p.hour * 3600 + p.minute * 60 + p.second;
		if (isInWindow(daySec)) return candidate;
	}
	return null;
}

function computeNextAlarmText(a, nowSec = Math.floor(Date.now() / 1000)) {
	if (!Number(a.enabled)) return 'Disabled';

	const alarmState = Number(a.alarm_state) || 0;
	const tz = a.timezone || 'Europe/Copenhagen';

	if (alarmState === 0) {
		const nextWin = getNextActiveWindowStartEpoch(nowSec, a.active_from_sec, a.active_to_sec, tz);
		if (nextWin && nextWin > nowSec) {
			return `Not active (window opens ${formatEpochLocal(nextWin, tz)})`;
		}
		return 'Not active (evaluated every 60s)';
	}

	if (a.condition_state !== undefined && Number(a.condition_state) === 0) {
		return 'Condition OK';
	}

	const repeat = Number(a.repeat) || 0;
	const snooze = Number(a.snooze) || 0;

	if (repeat <= 0) return 'Active — no repeats configured';

	const count = Number(a.alarm_count) || 0;
	const initialNoBackoff = Number(a.initial_no_backoff) || 2;
	const useBackoff = Boolean(Number(a.exp_backoff_enabled)) && repeat < 86400;

	let interval = repeat;
	if (useBackoff && count >= initialNoBackoff) {
		interval = Math.min(86400, repeat * Math.pow(2, count - initialNoBackoff));
	}

	const lastNotif = Number(a.last_notification) || 0;
	if (!lastNotif) return 'Due on next 60s poll';

	const rawNext = lastNotif + interval + snooze;
	let candidate = rawNext <= nowSec ? nowSec : Math.ceil(rawNext / 60) * 60;
	const overdue = rawNext <= nowSec;

	const nextWin = getNextActiveWindowStartEpoch(candidate, a.active_from_sec, a.active_to_sec, tz);
	let suffix = snooze > 0 ? ' (includes snooze)' : '';
	if (nextWin && nextWin > candidate) {
		candidate = nextWin;
		suffix += ' (waits for active window)';
	} else if (overdue) {
		suffix += ' (overdue / pending poll)';
	}

	return `${formatEpochLocal(candidate, tz)}${suffix}`;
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

document.addEventListener('DOMContentLoaded', () => {
	const urlParams = new URLSearchParams(window.location.search);
	const isEmbedded = urlParams.get('embed') === '1';
	if (isEmbedded) {
		document.documentElement.classList.add('is-embedded');
		document.body.classList.add('is-embedded');
	}

	const filterInput = document.getElementById('alarmSearch');
	const activeCheckbox = document.getElementById('activeAlarms');
	const container = document.getElementById('alarmContainer');
	const banner = document.getElementById('alarmStatusBanner');

	const addAlarmBtn = document.getElementById('addAlarmBtn');
	const overlay = document.getElementById('alarmOverlay');
	const sheet = overlay ? overlay.querySelector('.alarm-overlay-sheet') : null;
	const overlayBody = overlay ? overlay.querySelector('.alarm-overlay-body') : null;
	const handleArea = document.getElementById('alarmOverlayHandleArea');
	const overlayTitle = document.getElementById('alarmOverlayTitle');
	const overlaySubtitle = document.getElementById('alarmOverlaySubtitle');
	const overlayStatusMsg = document.getElementById('overlayStatusMsg');
	const overlayForm = document.getElementById('alarmOverlayForm');
	const cancelOverlayBtn = document.getElementById('cancelAlarmOverlayBtn');
	const deleteOverlayBtn = document.getElementById('overlayDeleteBtn');
	const submitOverlayBtn = document.getElementById('overlaySubmitBtn');

	const serialGroup = document.getElementById('overlaySerialGroup');
	const serialSelect = document.getElementById('overlaySerialSelect');
	const autoSection = document.getElementById('overlayAutoSection');
	const ignoreAutoCheckbox = document.getElementById('overlayIgnoreAutoUpdate');
	const ignoreAutoHint = document.getElementById('overlayIgnoreAutoHint');
	const conditionField = document.getElementById('overlayCondition');
	const conditionPopup = document.getElementById('overlayConditionPopup');
	const nextAlarmHint = document.getElementById('overlayNextAlarmHint');

	if (container) container.style.opacity = '0';

	function notifyParent(message) {
		try {
			if (window.parent && window.parent !== window) {
				window.parent.postMessage(message, '*');
			}
		} catch (e) {
			// Ignore cross-origin errors
		}
	}

	function showBanner(msg) {
		if (!banner) return;
		banner.textContent = msg;
		banner.classList.remove('hidden');
	}

	function setOverlayStatus(type, msg) {
		if (!overlayStatusMsg) return;
		if (!msg) {
			overlayStatusMsg.style.display = 'none';
			overlayStatusMsg.textContent = '';
			overlayStatusMsg.className = 'status-msg';
			return;
		}
		overlayStatusMsg.className = `status-msg status-${type}`;
		overlayStatusMsg.textContent = msg;
		overlayStatusMsg.style.display = 'block';
	}

	function openOverlayAnim() {
		if (!overlay) return;
		if (closeTimer) {
			clearTimeout(closeTimer);
			closeTimer = null;
		}
		if (overlayBody) overlayBody.scrollTop = 0;
		overlay.classList.remove('is-closing');
		if (sheet) {
			sheet.classList.remove('is-closing');
			sheet.style.transition = '';
			sheet.style.transform = '';
		}
		overlay.style.opacity = '';
		overlay.classList.remove('hidden');
		requestAnimationFrame(() => {
			overlay.classList.add('is-open');
			if (overlayBody) overlayBody.scrollTop = 0;
		});
	}

	function closeOverlay() {
		if (!overlay) return;
		if (closeTimer) {
			clearTimeout(closeTimer);
			closeTimer = null;
		}
		if (conditionPopup) conditionPopup.style.display = 'none';
		currentOverlayAlarm = null;
		setOverlayStatus('', '');

		if (sheet) {
			sheet.style.transition = '';
			sheet.style.transform = '';
			sheet.classList.add('is-closing');
		}
		overlay.classList.add('is-closing');
		overlay.classList.remove('is-open');
		overlay.style.opacity = isEmbedded ? '' : '0';

		if (isEmbedded) {
			notifyParent({ type: 'alarm-overlay-closing' });
		}

		const closeDelayMs = isEmbedded ? 310 : 260;
		closeTimer = window.setTimeout(() => {
			closeTimer = null;
			overlay.classList.remove('is-closing');
			if (sheet) {
				sheet.classList.remove('is-closing');
				sheet.style.transform = '';
				sheet.style.transition = '';
			}
			overlay.style.opacity = '';
			if (!overlay.classList.contains('is-open')) {
				overlay.classList.add('hidden');
			}
			notifyParent({ type: 'alarm-overlay-closed' });
		}, closeDelayMs);
	}

	function populateSerialSelect(selectedSerial = '') {
		if (!serialSelect) return;

		const map = new Map();
		allMetersList.forEach(m => {
			if (m.serial) {
				map.set(String(m.serial), {
					serial: String(m.serial),
					info: m.info || '',
					groupName: m.groupName || ''
				});
			}
		});

		allAlarmsData.forEach(group => {
			(group.alarms || []).forEach(a => {
				if (a.serial && !map.has(String(a.serial))) {
					map.set(String(a.serial), {
						serial: String(a.serial),
						info: a.info || '',
						groupName: group.group_name || ''
					});
				}
			});
		});

		const options = Array.from(map.values()).sort((a, b) =>
			`${a.groupName} ${a.info} ${a.serial}`.localeCompare(`${b.groupName} ${b.info} ${b.serial}`)
		);

		serialSelect.innerHTML = '<option value="">Select meter serial...</option>';
		options.forEach(opt => {
			const el = document.createElement('option');
			el.value = opt.serial;
			const labelParts = [opt.serial];
			if (opt.info) labelParts.push(opt.info);
			if (opt.groupName) labelParts.push(`(${opt.groupName})`);
			el.textContent = labelParts.join(' — ');
			serialSelect.appendChild(el);
		});

		if (selectedSerial) {
			serialSelect.value = String(selectedSerial);
		}
	}

	function openCreateOverlay() {
		if (!overlay || !overlayForm) return;
		overlayMode = 'create';
		currentOverlayAlarm = null;
		overlayForm.reset();
		setOverlayStatus('', '');

		document.getElementById('overlayAlarmId').value = '';
		overlayTitle.textContent = 'New alarm';
		overlaySubtitle.textContent = 'Select a meter serial and configure alarm rules';

		serialGroup.style.display = 'block';
		serialSelect.required = true;
		populateSerialSelect();

		autoSection.style.display = 'none';
		nextAlarmHint.style.display = 'none';
		conditionField.classList.remove('label-red-border');

		document.getElementById('overlayEnabled').checked = true;
		document.getElementById('overlaySmsEnabled').checked = true;
		document.getElementById('overlayPushEnabled').checked = false;
		document.getElementById('overlayTimezone').value = 'Europe/Copenhagen';
		document.getElementById('overlayRepeat').value = '0';
		document.getElementById('overlayDefaultSnooze').value = '1800';
		document.getElementById('overlayUpMessage').value = 'normal';
		document.getElementById('overlayDownMessage').value = 'alarm';

		deleteOverlayBtn.style.display = 'none';
		submitOverlayBtn.style.display = 'inline-flex';
		submitOverlayBtn.textContent = 'Create alarm';

		openOverlayAnim();
		serialSelect.focus({ preventScroll: true });
	}

	async function openEditOverlay(alarmId) {
		if (!overlay) return;
		overlayMode = 'edit';
		setOverlayStatus('', '');
		overlayTitle.textContent = `Alarm #${alarmId}`;
		overlaySubtitle.textContent = 'Loading...';
		serialGroup.style.display = 'none';
		serialSelect.required = false;
		deleteOverlayBtn.style.display = 'none';
		submitOverlayBtn.style.display = 'none';
		openOverlayAnim();

		try {
			const res = await fetch(`/api/alarm_detail?id=${encodeURIComponent(alarmId)}`, {
				credentials: 'include',
				cache: 'no-store'
			});
			const data = await res.json();
			if (!res.ok || !data.success || !data.alarm) {
				throw new Error(data.error || 'Failed to load alarm');
			}

			const a = data.alarm;
			currentOverlayAlarm = a;

			document.getElementById('overlayAlarmId').value = a.id;
			overlayTitle.textContent = `Alarm #${a.id}`;
			overlaySubtitle.innerHTML = `<a href="detail.epl?serial=${encodeURIComponent(a.serial)}">${escapeHtml(a.serial)}</a> ${escapeHtml(a.info || '')}`;

			document.getElementById('overlayEnabled').checked = Boolean(Number(a.enabled));

			if (a.auto_id) {
				autoSection.style.display = 'block';
				ignoreAutoCheckbox.checked = Boolean(Number(a.ignore_auto_update));
				ignoreAutoHint.textContent = Number(a.ignore_auto_update)
					? '⚠ This alarm is manually managed (not synced with template)'
					: '✓ This alarm follows template updates';
			} else {
				autoSection.style.display = 'none';
			}

			let formattedPhone = a.sms_notification || '';
			if (formattedPhone && typeof NabovarmeNumberPhone !== 'undefined') {
				const phone = NabovarmeNumberPhone.new(formattedPhone);
				if (phone && phone.isValid()) formattedPhone = phone.compact();
			}
			document.getElementById('overlaySmsNotification').value = formattedPhone;

			document.getElementById('overlaySmsEnabled').checked = Boolean(Number(a.sms_enabled ?? 1));
			document.getElementById('overlayPushEnabled').checked = Boolean(Number(a.push_enabled ?? 0));

			conditionField.value = a.condition || '';
			conditionField.classList.toggle('label-red-border', Boolean(a.condition_error));

			document.getElementById('overlayActiveFrom').value = secToHHMM(a.active_from_sec);
			document.getElementById('overlayActiveTo').value = secToHHMM(a.active_to_sec);
			document.getElementById('overlayTimezone').value = a.timezone || 'Europe/Copenhagen';

			document.getElementById('overlayRepeat').value = a.repeat || 0;
			nextAlarmHint.textContent = `(next alarm: ${computeNextAlarmText(a)})`;
			nextAlarmHint.style.display = 'block';

			document.getElementById('overlayDefaultSnooze').value = a.default_snooze || 1800;
			document.getElementById('overlayUpMessage').value = a.up_message || '';
			document.getElementById('overlayDownMessage').value = a.down_message || '';
			document.getElementById('overlayComment').value = a.comment || '';

			const isAdmin = Boolean(Number(a.is_admin));
			submitOverlayBtn.style.display = isAdmin ? 'inline-flex' : 'none';
			deleteOverlayBtn.style.display = isAdmin ? 'inline-flex' : 'none';
			submitOverlayBtn.textContent = 'Save changes';

			if (overlayBody) overlayBody.scrollTop = 0;
		} catch (err) {
			setOverlayStatus('error', err.message);
		}
	}

	if (container) {
		container.addEventListener('click', function (e) {
			const phoneLink = e.target.closest('.phone-link');
			if (phoneLink) {
				e.preventDefault();
				const phone = phoneLink.dataset.phone;
				if (filterInput && phone) {
					filterInput.value = phone;
					filterAlarms();
					filterInput.focus();
				}
				return;
			}

			const detailLink = e.target.closest('.alarm-detail-link');
			if (detailLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
				e.preventDefault();
				const alarmId = detailLink.dataset.alarmId;
				if (alarmId) openEditOverlay(alarmId);
			}
		});
	}

	const isActiveAlarm = alarm => Number(alarm.enabled) > 0 && Number(alarm.condition_state) > 0;

	const matchesSearch = (alarm, searchText) => {
		const textToCheck = [alarm.info, alarm.serial, alarm.comment, alarm.condition, alarm.normalizedSms]
			.map(s => (s || '').toLowerCase())
			.join(' ');
		return searchText === '' || textToCheck.includes(searchText);
	};

	function updateURLState(searchText, activeOnly) {
		if (isEmbedded) return;
		const params = new URLSearchParams(window.location.search);
		searchText ? params.set('q', searchText) : params.delete('q');
		activeOnly ? params.set('active', '1') : params.delete('active');
		history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`);
	}

	function loadStateFromURL() {
		const params = new URLSearchParams(window.location.search);
		return { search: params.get('q') || '', activeOnly: params.get('active') === '1' };
	}

	if (!isEmbedded) {
		bindScrollPersistence(SCROLL_KEY);
		enableAutoRestore(SCROLL_KEY);
	}

	async function fetchMetersList() {
		try {
			const res = await fetch('/api/meters', { credentials: 'include', cache: 'no-store' });
			if (!res.ok) return;
			const groups = await res.json();
			const list = [];
			(groups || []).forEach(g => {
				(g.meters || []).forEach(m => {
					if (m.serial) {
						list.push({
							serial: String(m.serial),
							info: m.info || '',
							groupName: g.group_name || ''
						});
					}
				});
			});
			allMetersList = list;
		} catch (e) {
			console.warn('Could not load meters list:', e);
		}
	}

	async function fetchAlarmTemplates() {
		try {
			const res = await fetch('/api/alarm_templates', { credentials: 'include' });
			if (res.ok) alarmTemplates = await res.json();
		} catch (e) {
			console.warn('Could not load alarm templates:', e);
		}
	}

	async function fetchAlarms() {
		try {
			const response = await fetch('/api/alarms', { cache: 'no-store' });
			if (!response.ok) throw new Error(`API error: ${response.status}`);
			const rawData = await response.json();

			allAlarmsData = rawData.map(group => ({
				...group,
				alarms: group.alarms.map(alarm => {
					let normalized = alarm.sms_notification;
					if (alarm.sms_notification) {
						const phone = NabovarmeNumberPhone.new(alarm.sms_notification);
						if (phone && phone.isValid()) normalized = phone.compact();
					}
					return { ...alarm, normalizedSms: normalized };
				})
			}));
			return allAlarmsData;
		} catch (error) {
			if (container) container.innerHTML = `<p class="error">Failed to load alarms: ${error.message}</p>`;
			return [];
		}
	}

	function renderAlarms(data) {
		if (!container) return;
		container.innerHTML = '';
		data.forEach(group => {
			const groupDiv = document.createElement('div');
			groupDiv.className = 'alarm-group';
			groupDiv.textContent = group.group_name;
			container.appendChild(groupDiv);

			const alarmsBySerial = {};
			const serialOrder = [];
			group.alarms.forEach(alarm => {
				if (!alarmsBySerial[alarm.serial]) { alarmsBySerial[alarm.serial] = []; serialOrder.push(alarm.serial); }
				alarmsBySerial[alarm.serial].push(alarm);
			});

			serialOrder.forEach(serial => {
				const alarms = alarmsBySerial[serial];
				const alarmInfo = alarms[0];
				const serialBlock = document.createElement('div');
				serialBlock.className = 'alarm-serial-block';

				const infoDiv = document.createElement('div');
				infoDiv.className = 'alarm-info';
				infoDiv.innerHTML = `<a href="detail.epl?serial=${encodeURIComponent(alarmInfo.serial)}">${escapeHtml(alarmInfo.serial)}</a> ${escapeHtml(alarmInfo.info || '')}`;
				serialBlock.appendChild(infoDiv);

				const tableWrapper = document.createElement('div');
				tableWrapper.className = 'alarm-table-wrapper';
				tableWrapper.innerHTML = `
					<div class="alarm-columns">
						<div>ID</div><div>Alarm receiver</div><div>Condition</div>
						<div>Repeating</div><div>Snoozed</div><div>Active window</div><div>Comment</div>
					</div>`;

				alarms.forEach(alarm => {
					const rowDiv = document.createElement('div');
					rowDiv.className = 'alarm-row' + (isActiveAlarm(alarm) ? ' alarm-active' : '');

					const from = secToHHMM(alarm.active_from_sec);
					const to = secToHHMM(alarm.active_to_sec);
					const windowText = (from || to) ? `${from || ''} → ${to || ''}` : '';

					let smsReceiverHtml = '';
					if (alarm.sms_notification) {
						const phone = NabovarmeNumberPhone.new(alarm.sms_notification);
						smsReceiverHtml = phone && phone.isValid()
							? `<a href="#" class="phone-link" style="white-space: nowrap;" data-phone="${escapeHtml(phone.compact())}">${escapeHtml(phone.obj.formatInternational())}</a>`
							: escapeHtml(alarm.sms_notification);
					}

					rowDiv.innerHTML = `
						<div><a href="alarms_detail.html?id=${encodeURIComponent(alarm.id)}" class="alarm-detail-link" data-alarm-id="${escapeHtml(alarm.id)}">${escapeHtml(alarm.id || '')}</a></div>
						<div>${smsReceiverHtml}</div>
						<div class="condition${alarm.enabled > 0 ? '' : ' alarm-disabled'}">${escapeHtml(alarm.condition || '')}</div>
						<div>${alarm.repeat ? `every ${escapeHtml(alarm.repeat)}` : 'no'}</div>
						<div>${escapeHtml(alarm.snooze || 'no')}</div>
						<div>${escapeHtml(windowText)}</div>
						<div>${escapeHtml(alarm.comment || '')}</div>`;
					tableWrapper.appendChild(rowDiv);
				});
				serialBlock.appendChild(tableWrapper);
				container.appendChild(serialBlock);
			});
		});
	}

	function filterAlarms() {
		if (!filterInput || !activeCheckbox) return;
		const searchText = filterInput.value.toLowerCase();
		const activeOnly = activeCheckbox.checked;
		updateURLState(searchText, activeOnly);
		const filteredData = allAlarmsData.map(group => ({
			group_name: group.group_name,
			alarms: group.alarms.filter(alarm => matchesSearch(alarm, searchText) && (!activeOnly || isActiveAlarm(alarm)))
		})).filter(group => group.alarms.length > 0);
		renderAlarms(filteredData);
		currentLinkIndex = -1;
	}

	function debounce(fn, delay = 300) {
		let timeoutId;
		return (...args) => { clearTimeout(timeoutId); timeoutId = setTimeout(() => fn(...args), delay); };
	}

	if (addAlarmBtn) addAlarmBtn.addEventListener('click', openCreateOverlay);
	if (cancelOverlayBtn) cancelOverlayBtn.addEventListener('click', closeOverlay);
	if (overlay) {
		overlay.addEventListener('click', (e) => {
			if (e.target === overlay) closeOverlay();
		});
	}

	// Drag up on bottom handle to close on touch/pointer devices (and click/Enter/Space fallback)
	if (handleArea && sheet && overlay) {
		let dragStartY = 0;
		let dragCurrentY = 0;
		let isDragging = false;
		let didDrag = false;
		let activeSource = null; // 'touch' | 'pointer'

		function beginDrag(clientY, source, e) {
			if (overlay.classList.contains('hidden')) return;
			if (activeSource === 'touch' && source === 'pointer') return;
			activeSource = source;
			if (e && e.cancelable) e.preventDefault();
			if (window.getSelection) window.getSelection().removeAllRanges();
			dragStartY = clientY;
			dragCurrentY = 0;
			isDragging = true;
			didDrag = false;
			if (!isEmbedded) sheet.style.transition = 'none';
			handleArea.style.cursor = 'grabbing';
			if (source === 'pointer' && e && handleArea.setPointerCapture) {
				try { handleArea.setPointerCapture(e.pointerId); } catch (_) {}
			}
		}

		function moveDrag(clientY, source, e) {
			if (!isDragging || activeSource !== source) return;
			if (e && e.cancelable) e.preventDefault();
			const dy = clientY - dragStartY;
			if (dy < 0) {
				didDrag = true;
				dragCurrentY = dy;
				if (isEmbedded) {
					notifyParent({ type: 'alarm-overlay-drag', dy });
				} else {
					sheet.style.transform = `translateY(${dy}px)`;
					const fade = Math.max(0, 1 + dy / (sheet.offsetHeight * 0.7));
					overlay.style.opacity = String(fade);
				}
			} else {
				dragCurrentY = 0;
				if (isEmbedded) {
					notifyParent({ type: 'alarm-overlay-drag', dy: 0 });
				} else {
					sheet.style.transform = 'translateY(0)';
					overlay.style.opacity = '';
				}
			}
		}

		function finishDrag(source, e) {
			if (!isDragging || activeSource !== source) return;
			isDragging = false;
			activeSource = null;
			sheet.style.transition = '';
			handleArea.style.cursor = '';
			if (source === 'pointer' && e && handleArea.hasPointerCapture && handleArea.hasPointerCapture(e.pointerId)) {
				try { handleArea.releasePointerCapture(e.pointerId); } catch (_) {}
			}

			const shouldClose = dragCurrentY < -90;
			sheet.style.transform = '';
			overlay.style.opacity = '';

			if (isEmbedded) {
				notifyParent({ type: 'alarm-overlay-drag-end', dy: dragCurrentY, shouldClose });
				if (shouldClose) closeOverlay();
			} else if (shouldClose || !didDrag) {
				closeOverlay();
			}
			dragCurrentY = 0;
			didDrag = false;
		}

		handleArea.addEventListener('touchstart', (e) => {
			if (!e.touches || !e.touches.length) return;
			beginDrag(e.touches[0].clientY, 'touch', e);
		}, { passive: false });

		handleArea.addEventListener('touchmove', (e) => {
			if (!e.touches || !e.touches.length) return;
			moveDrag(e.touches[0].clientY, 'touch', e);
		}, { passive: false });

		handleArea.addEventListener('touchend', (e) => finishDrag('touch', e), { passive: false });
		handleArea.addEventListener('touchcancel', (e) => finishDrag('touch', e), { passive: false });

		handleArea.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'touch') return;
			beginDrag(e.clientY, 'pointer', e);
		});

		handleArea.addEventListener('pointermove', (e) => {
			if (e.pointerType === 'touch') return;
			moveDrag(e.clientY, 'pointer', e);
		});

		handleArea.addEventListener('pointerup', (e) => {
			if (e.pointerType === 'touch') return;
			finishDrag('pointer', e);
		});

		handleArea.addEventListener('pointercancel', (e) => {
			if (e.pointerType === 'touch') return;
			finishDrag('pointer', e);
		});

		handleArea.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				closeOverlay();
			}
		});
	}

	window.addEventListener('message', (e) => {
		if (!e.data || typeof e.data !== 'object') return;
		if (e.data.type === 'open-alarm-edit' && e.data.alarmId) {
			openEditOverlay(String(e.data.alarmId));
		}
	});

	if (overlayForm) {
		overlayForm.addEventListener('submit', async (e) => {
			e.preventDefault();
			setOverlayStatus('', '');

			const payload = {
				enabled: document.getElementById('overlayEnabled').checked ? 1 : 0,
				ignore_auto_update: ignoreAutoCheckbox?.checked ? 1 : 0,
				sms_notification: document.getElementById('overlaySmsNotification').value,
				sms_enabled: document.getElementById('overlaySmsEnabled').checked ? 1 : 0,
				push_enabled: document.getElementById('overlayPushEnabled').checked ? 1 : 0,
				condition: conditionField.value,
				active_from: document.getElementById('overlayActiveFrom').value,
				active_to: document.getElementById('overlayActiveTo').value,
				timezone: document.getElementById('overlayTimezone').value,
				repeat: document.getElementById('overlayRepeat').value,
				default_snooze: document.getElementById('overlayDefaultSnooze').value,
				up_message: document.getElementById('overlayUpMessage').value,
				down_message: document.getElementById('overlayDownMessage').value,
				comment: document.getElementById('overlayComment').value
			};

			try {
				if (overlayMode === 'create') {
					payload.serial = serialSelect.value;
					const res = await fetch('/api/alarms', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						credentials: 'include',
						body: JSON.stringify(payload)
					});
					const data = await res.json();
					if (!res.ok || !data.success) throw new Error(data.error || 'Create failed');

					closeOverlay();
					showBanner(`Alarm #${data.id} created.`);
					await fetchAlarms();
					filterAlarms();
					notifyParent({ type: 'alarm-updated', id: data.id });
				} else {
					const alarmId = document.getElementById('overlayAlarmId').value;
					const res = await fetch(`/api/alarm_detail?id=${encodeURIComponent(alarmId)}`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						credentials: 'include',
						body: JSON.stringify(payload)
					});
					const data = await res.json();
					if (!res.ok || !data.success) throw new Error(data.error || 'Update failed');

					setOverlayStatus('success', 'Alarm updated successfully');
					await fetchAlarms();
					filterAlarms();
					notifyParent({ type: 'alarm-updated', id: alarmId });
				}
			} catch (err) {
				setOverlayStatus('error', err.message);
			}
		});
	}

	if (deleteOverlayBtn) {
		deleteOverlayBtn.addEventListener('click', async () => {
			const alarmId = document.getElementById('overlayAlarmId')?.value;
			if (!alarmId) return;
			if (!confirm(`Delete alarm #${alarmId}? This cannot be undone.`)) return;

			setOverlayStatus('', '');
			try {
				const res = await fetch(`/api/alarm_detail?id=${encodeURIComponent(alarmId)}`, {
					method: 'DELETE',
					credentials: 'include'
				});
				const data = await res.json();
				if (!res.ok || !data.success) throw new Error(data.error || 'Delete failed');

				closeOverlay();
				showBanner(`Alarm #${alarmId} deleted.`);
				await fetchAlarms();
				filterAlarms();
				notifyParent({ type: 'alarm-deleted', id: alarmId });
			} catch (err) {
				setOverlayStatus('error', err.message);
			}
		});
	}

	let triggerIndex = -1;
	function showConditionPopup() {
		if (!alarmTemplates.length || !conditionPopup) return;
		conditionPopup.innerHTML = '';
		alarmTemplates.forEach(opt => {
			const div = document.createElement('div');
			div.className = 'popup-item';
			div.innerHTML = `<div class="popup-label">${escapeHtml(opt.label || opt.description || '')}</div>`;
			div.onclick = () => {
				const text = conditionField.value;
				const before = text.substring(0, triggerIndex);
				const after = text.substring(conditionField.selectionEnd);
				conditionField.value = `${before}${opt.condition} ${after}`;
				const pos = (before + opt.condition + ' ').length;
				conditionField.focus();
				conditionField.setSelectionRange(pos, pos);
				conditionPopup.style.display = 'none';
			};
			conditionPopup.appendChild(div);
		});
		conditionPopup.style.top = `${conditionField.offsetTop + conditionField.offsetHeight + 4}px`;
		conditionPopup.style.left = '0px';
		conditionPopup.style.display = 'block';
	}

	if (conditionField) {
		conditionField.addEventListener('input', () => {
			const cursorPos = conditionField.selectionStart;
			const text = conditionField.value;
			const lastAt = text.lastIndexOf('@', cursorPos - 1);
			if (lastAt !== -1 && (cursorPos - lastAt <= 30)) {
				triggerIndex = lastAt;
				showConditionPopup();
			} else if (conditionPopup) {
				conditionPopup.style.display = 'none';
			}
		});
	}

	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape' && overlay && !overlay.classList.contains('hidden')) {
			closeOverlay();
			return;
		}

		if (e.key.toLowerCase() === 'f' && (e.ctrlKey || e.altKey) && !e.metaKey) {
			if (filterInput) {
				e.preventDefault();
				filterInput.focus();
				filterInput.select();
				return;
			}
		}

		if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
		const menuEl = document.getElementById('menu');
		if (menuEl && menuEl.classList.contains('show')) return;
		const links = Array.from(document.querySelectorAll('.alarm-row a, .alarm-info a')).filter(l => l.getBoundingClientRect().width > 0);
		if (!links.length) return;
		e.preventDefault();
		currentLinkIndex = e.key === 'ArrowDown' ? (currentLinkIndex + 1) % links.length : (currentLinkIndex - 1 + links.length) % links.length;
		links[currentLinkIndex].focus();
	});

	async function init() {
		const initialEditId = urlParams.get('edit') || urlParams.get('alarm_id');

		if (!isEmbedded) {
			const pushPermission = (typeof Notification !== 'undefined') ? Notification.permission : 'granted';
			const pushDismissed = localStorage.getItem('push_prompt_dismissed');
			if (filterInput && (pushPermission !== 'default' || pushDismissed)) {
				filterInput.focus();
			}

			await Promise.all([fetchAlarms(), fetchMetersList(), fetchAlarmTemplates()]);
			const urlState = loadStateFromURL();
			if (filterInput) filterInput.value = urlState.search;
			if (activeCheckbox) activeCheckbox.checked = urlState.activeOnly;
			filterAlarms();

			const savedY = parseInt(sessionStorage.getItem(SCROLL_KEY) || '0', 10);
			if (savedY > 0) {
				requestAnimationFrame(() => {
					window.scrollTo(0, savedY);
					if (container) container.style.opacity = '1';
				});
			} else if (container) {
				container.style.opacity = '1';
			}

			if (filterInput) filterInput.addEventListener('input', debounce(filterAlarms));
			if (activeCheckbox) activeCheckbox.addEventListener('change', filterAlarms);
		} else {
			await Promise.all([fetchMetersList(), fetchAlarmTemplates()]);
		}

		if (initialEditId && /^\d+$/.test(initialEditId)) {
			openEditOverlay(initialEditId);
		}
	}
	init();
});
