const params = new URLSearchParams(window.location.search);
const highlightKey = params.get('key') || '';

async function loadNotifications() {
	const list = document.getElementById('list');
	try {
		const res = await fetch('/api/notifications', { credentials: 'include' });
		if (res.status === 403) {
			list.innerHTML = '<div class="empty">Du er ikke logget ind.</div>';
			return;
		}
		const data = await res.json();
		const items = data.notifications || [];

		if (!items.length) {
			list.innerHTML = '<div class="empty">Ingen nye notifikationer</div>';
			return;
		}

		list.innerHTML = '';
		items.forEach(item => list.appendChild(createRow(item)));
	} catch (err) {
		list.innerHTML = '<div class="empty">Kunne ikke hente notifikationer.</div>';
	}
}

function createRow(item) {
	const row = document.createElement('div');
	row.className = 'swipe-row';

	const del = document.createElement('div');
	del.className = 'delete-action';
	del.textContent = 'Fjern';
	del.onclick = () => dismissItem(item.id, row);

	const card = document.createElement('div');
	card.className = 'card' + (highlightKey && item.snooze_auth_key === highlightKey ? ' highlight' : '');

	const hasSnooze = !!item.snooze_auth_key;
	const snoozeButtons = hasSnooze ? `
		<div class="actions">
			<button class="btn" onclick="snoozeAlarm('${item.snooze_auth_key}', 1800, this)">Snooze 30m</button>
			<button class="btn" onclick="snoozeAlarm('${item.snooze_auth_key}', 3600, this)">1t</button>
			<button class="btn" onclick="snoozeAlarm('${item.snooze_auth_key}', 86400, this)">24t</button>
			<a class="btn secondary" style="text-decoration:none" href="/snooze.html?${encodeURIComponent(item.snooze_auth_key)}">Flere…</a>
		</div>
	` : '';

	card.innerHTML = `
		<div class="card-top">
			<div class="title">${escapeHtml(item.title || 'Notifikation')}</div>
			<div class="time">${escapeHtml(item.time_str || '')}</div>
		</div>
		<div class="body">${escapeHtml(item.message || '')}</div>
		${snoozeButtons}
		<div class="status"></div>
	`;

	attachSwipe(card, del, () => dismissItem(item.id, row));

	row.appendChild(del);
	row.appendChild(card);
	return row;
}

async function snoozeAlarm(authKey, seconds, btn) {
	const card = btn.closest('.card');
	const status = card.querySelector('.status');
	try {
		const res = await fetch(`/api/snooze/${encodeURIComponent(authKey)}/${seconds}`);
		const data = await res.json();
		if (data.authorized) {
			status.textContent = `Snoozet i ${data.alarm.snooze_human}`;
		} else {
			status.textContent = 'Kunne ikke snooze alarmen.';
		}
	} catch (e) {
		status.textContent = 'Netværksfejl ved snooze.';
	}
}

async function dismissItem(id, row) {
	row.style.opacity = '0';
	setTimeout(() => row.remove(), 200);
	await fetch('/api/notifications', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		credentials: 'include',
		body: JSON.stringify({ id: Number(id) })
	});
}

function attachSwipe(card, delBtn, onFullSwipe) {
	let startX = 0;
	let currentX = 0;
	let dragging = false;

	card.addEventListener('touchstart', e => {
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
		}
	}, { passive: true });

	card.addEventListener('touchend', () => {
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
