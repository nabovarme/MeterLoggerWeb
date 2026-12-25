let allAlarmsData = []; // global, preserved
let currentLinkIndex = -1; // index for keyboard navigation

const SCROLL_KEY = 'alarms_scroll';

// Force browser to let us handle the scrolling entirely
if ('scrollRestoration' in history) {
	history.scrollRestoration = 'manual';
}

document.addEventListener('DOMContentLoaded', () => {
	const filterInput = document.getElementById('alarmSearch');
	const activeCheckbox = document.getElementById('activeAlarms');
	const container = document.getElementById('alarmContainer');
	const addAlarmBtn = document.getElementById('addAlarmBtn');
	const addAlarmModal = document.getElementById('addAlarmModal');
	const addAlarmForm = document.getElementById('addAlarmForm');
	const cancelAddAlarmBtn = document.getElementById('cancelAddAlarmBtn');
	const addAlarmError = document.getElementById('addAlarmError');

	// Prevent "flicker" or "jump" by hiding until position is set
	container.style.opacity = '0';

	// =======================================================
	// Event Delegation for Phone Links
	// =======================================================
	container.addEventListener('click', function (e) {
		const targetLink = e.target.closest('.phone-link');
		if (!targetLink) return;
		e.preventDefault();
		const phone = targetLink.dataset.phone;
		if (filterInput && phone) {
			filterInput.value = phone;
			filterAlarms(); // Calls URL sync and UI re-render
			filterInput.focus();
		}
	});

	// Helper: Check if alarm is active
	const isActiveAlarm = alarm => Number(alarm.enabled) > 0 && Number(alarm.condition_state) > 0;

	// Simple, fast match against pre-normalized data
	const matchesSearch = (alarm, searchText) => {
		const textToCheck = [alarm.info, alarm.serial, alarm.comment, alarm.condition, alarm.normalizedSms].map(s => (s || '').toLowerCase()).join(' ');
		return searchText === '' || textToCheck.includes(searchText);
	};

	// Convert seconds since midnight → HH:MM
	function secToHHMM(sec) {
		if (sec === null || sec === undefined || sec === '') return '';
		const s = Number(sec);
		if (isNaN(s)) return '';
		return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
	}

	// =========================
	// URL STATE HANDLING
	// =========================
	function updateURLState(searchText, activeOnly) {
		const params = new URLSearchParams(window.location.search);
		searchText ? params.set('q', searchText) : params.delete('q');
		activeOnly ? params.set('active', '1') : params.delete('active');
		history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`);
	}

	function loadStateFromURL() {
		const params = new URLSearchParams(window.location.search);
		return { search: params.get('q') || '', activeOnly: params.get('active') === '1' };
	}

	// =========================
	// SCROLL (global manager)
	// =========================
	bindScrollPersistence(SCROLL_KEY);
	enableAutoRestore(SCROLL_KEY);

	// Fetch alarms from API
	// Pre-normalize phone numbers immediately upon fetching
	async function fetchAlarms() {
		try {
			const response = await fetch('/api/alarms');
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
			container.innerHTML = `<p class="error">Failed to load alarms: ${error.message}</p>`;
			return [];
		}
	}

	// Render alarms to container
	function renderAlarms(data) {
		container.innerHTML = '';
		data.forEach(group => {
			const groupDiv = document.createElement('div');
			groupDiv.className = 'alarm-group';
			groupDiv.textContent = group.group_name;
			container.appendChild(groupDiv);

			// Group alarms by serial, maintaining order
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
				infoDiv.innerHTML = `<a href="detail.epl?serial=${alarmInfo.serial}">${alarmInfo.serial}</a> ${alarmInfo.info || ''}`;
				serialBlock.appendChild(infoDiv);

				const tableWrapper = document.createElement('div');
				tableWrapper.className = 'alarm-table-wrapper';
				tableWrapper.innerHTML = `
					<div class="alarm-columns">
						<div>ID</div><div>Alarm receiver</div><div>Condition</div>
						<div>Repeating</div><div>Snoozed</div><div>Active window</div><div>Comment</div>
					</div>`;

				// Add each row
				alarms.forEach(alarm => {
					const rowDiv = document.createElement('div');
					rowDiv.className = 'alarm-row' + (isActiveAlarm(alarm) ? ' alarm-active' : '');

					const from = secToHHMM(alarm.active_from_sec);
					const to = secToHHMM(alarm.active_to_sec);
					let windowText = (from || to) ? `${from || ''} → ${to || ''}` : '';

					// Build the phone link with E164 formatted number
					let smsReceiverHtml = '';
					if (alarm.sms_notification) {
						const phone = NabovarmeNumberPhone.new(alarm.sms_notification);
						smsReceiverHtml = phone && phone.isValid()
							? `<a href="#" class="phone-link" style="white-space: nowrap;" data-phone="${phone.compact()}">${phone.obj.formatInternational()}</a>`
							: alarm.sms_notification;
					}

					rowDiv.innerHTML = `
						<div><a href="alarms_detail.html?id=${alarm.id}">${alarm.id || ''}</a></div>
						<div>${smsReceiverHtml}</div>
						<div class="condition${alarm.enabled > 0 ? '' : ' alarm-disabled'}">${alarm.condition}</div>
						<div>${alarm.repeat ? `every ${alarm.repeat}` : 'no'}</div>
						<div>${alarm.snooze || 'no'}</div>
						<div>${windowText}</div>
						<div>${alarm.comment || ''}</div>`;
					tableWrapper.appendChild(rowDiv);
				});
				serialBlock.appendChild(tableWrapper);
				container.appendChild(serialBlock);
			});
		});
	}

	// Filter alarms and re-render
	function filterAlarms() {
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

	// Debounce utility
	function debounce(fn, delay = 300) {
		let timeoutId;
		return (...args) => { clearTimeout(timeoutId); timeoutId = setTimeout(() => fn(...args), delay); };
	}

	if (addAlarmBtn && addAlarmModal) {
		addAlarmBtn.addEventListener('click', () => {
			addAlarmError.style.display = 'none';
			addAlarmModal.style.display = 'flex';
			document.getElementById('newSerial')?.focus();
		});
	}

	if (cancelAddAlarmBtn && addAlarmModal) {
		cancelAddAlarmBtn.addEventListener('click', () => {
			addAlarmModal.style.display = 'none';
		});
	}

	if (addAlarmForm) {
		addAlarmForm.addEventListener('submit', async (e) => {
			e.preventDefault();
			addAlarmError.style.display = 'none';

			const payload = {
				serial: document.getElementById('newSerial').value.trim(),
				condition: document.getElementById('newCondition').value.trim(),
				sms_notification: document.getElementById('newSms').value.trim(),
				enabled: document.getElementById('newEnabled').checked ? 1 : 0,
				sms_enabled: document.getElementById('newSmsEnabled').checked ? 1 : 0,
				push_enabled: document.getElementById('newPushEnabled').checked ? 1 : 0,
				comment: document.getElementById('newComment').value.trim()
			};

			try {
				const res = await fetch('/api/alarms', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					credentials: 'include',
					body: JSON.stringify(payload)
				});
				const data = await res.json();
				if (!res.ok || !data.success) throw new Error(data.error || 'Create failed');

				addAlarmModal.style.display = 'none';
				addAlarmForm.reset();
				await fetchAlarms();
				filterAlarms();
			} catch (err) {
				addAlarmError.textContent = err.message;
				addAlarmError.style.display = 'block';
			}
		});
	}

	// Keyboard shortcuts and navigation
	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape' && addAlarmModal && addAlarmModal.style.display === 'flex') {
			addAlarmModal.style.display = 'none';
			return;
		}

		// =========================
		// SEARCH SHORTCUT (Ctrl+F or Alt+F)
		// =========================
		if (e.key.toLowerCase() === 'f' && (e.ctrlKey || e.altKey) && !e.metaKey) {
			if (filterInput) {
				e.preventDefault();
				filterInput.focus();
				filterInput.select(); // Highlight existing text for quick re-typing
				return;
			}
		}

		// Arrow key navigation
		if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
		const menuEl = document.getElementById('menu');
		if (menuEl && menuEl.classList.contains('show')) return;
		const links = Array.from(document.querySelectorAll('.alarm-row a, .alarm-info a')).filter(l => l.getBoundingClientRect().width > 0);
		if (!links.length) return;
		e.preventDefault();
		currentLinkIndex = e.key === 'ArrowDown' ? (currentLinkIndex + 1) % links.length : (currentLinkIndex - 1 + links.length) % links.length;
		links[currentLinkIndex].focus();
	});

	// Initialize app
	async function init() {
		// Conditional auto-focus: Only focus search input if push banner is not active
		const pushPermission = (typeof Notification !== 'undefined') ? Notification.permission : 'granted';
		const pushDismissed = localStorage.getItem('push_prompt_dismissed');

		if (filterInput && (pushPermission !== 'default' || pushDismissed)) {
			filterInput.focus();
		}

		await fetchAlarms();
		const urlState = loadStateFromURL();
		filterInput.value = urlState.search;
		activeCheckbox.checked = urlState.activeOnly;
		filterAlarms();

		// SCROLL RESTORATION: Use requestAnimationFrame to sync with browser paint
		const savedY = parseInt(sessionStorage.getItem(SCROLL_KEY) || '0', 10);
		if (savedY > 0) {
			requestAnimationFrame(() => {
				window.scrollTo(0, savedY);
				container.style.opacity = '1';
			});
		} else {
			container.style.opacity = '1';
		}

		filterInput.addEventListener('input', debounce(filterAlarms));
		activeCheckbox.addEventListener('change', filterAlarms);
	}
	init();
});
