import React, { useEffect, useState } from 'react';
import { api } from '../api';

const EMPTY_FORM = {
	serial: '',
	name: '',
	condition: '',
	recipients: '',
	comment: '',
	enabled: true,
};

export function AlarmSheet({ alarmId, isCreate = false, onClose, onSaved, onDeleted }) {
	const [form, setForm] = useState(EMPTY_FORM);
	const [loading, setLoading] = useState(!isCreate);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState(null);

	useEffect(() => {
		if (isCreate || !alarmId) {
			setForm(EMPTY_FORM);
			setLoading(false);
			setError(null);
			return;
		}

		let active = true;
		setLoading(true);
		api
			.getAlarm(alarmId)
			.then((data) => {
				if (!active) return;
				const a = data.alarm || data;
				setForm({
					serial: a.serial || '',
					name: a.name || '',
					condition: a.condition || '',
					recipients: a.recipients || '',
					comment: a.comment || '',
					enabled: a.enabled !== false && Number(a.enabled) !== 0,
				});
				setError(null);
			})
			.catch((err) => {
				if (!active) return;
				if (err && err.status === 404) {
					setError('That alarm was already deleted');
				} else {
					setError(err instanceof Error ? err.message : 'Failed to load alarm');
				}
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, [alarmId, isCreate]);

	const handleSubmit = async (e) => {
		e.preventDefault();
		setSaving(true);
		setError(null);
		try {
			if (isCreate) {
				await api.createAlarm(form);
			} else {
				await api.updateAlarm(alarmId, form);
			}
			if (onSaved) onSaved();
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to save alarm');
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async () => {
		if (!alarmId || isCreate) return;
		setSaving(true);
		setError(null);
		try {
			await api.deleteAlarm(alarmId);
			if (onDeleted) onDeleted();
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to delete alarm');
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="sheet-backdrop" onClick={onClose}>
			<div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
				<div className="sheet-header">
					<h2>{isCreate ? 'Create alarm' : `Edit alarm #${alarmId}`}</h2>
					<button type="button" className="pill-btn ghost" onClick={onClose}>
						Close
					</button>
				</div>

				{loading && <div className="card">Loading…</div>}
				{error && <div className="banner error">{error}</div>}

				{!loading && (
					<form className="stack" onSubmit={handleSubmit}>
						<label className="field">
							<span>Serial</span>
							<input
								value={form.serial}
								onChange={(e) => setForm({ ...form, serial: e.target.value })}
								required
							/>
						</label>
						<label className="field">
							<span>Name</span>
							<input
								value={form.name}
								onChange={(e) => setForm({ ...form, name: e.target.value })}
							/>
						</label>
						<label className="field">
							<span>Condition</span>
							<input
								value={form.condition}
								onChange={(e) => setForm({ ...form, condition: e.target.value })}
							/>
						</label>
						<label className="field">
							<span>SMS / recipients</span>
							<input
								value={form.recipients}
								onChange={(e) => setForm({ ...form, recipients: e.target.value })}
							/>
						</label>
						<label className="field">
							<span>Comment</span>
							<textarea
								rows={3}
								value={form.comment}
								onChange={(e) => setForm({ ...form, comment: e.target.value })}
							/>
						</label>
						<label className="checkbox-field">
							<input
								type="checkbox"
								checked={form.enabled}
								onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
							/>
							<span>Enabled</span>
						</label>

						<div className="sheet-actions">
							{!isCreate && (
								<button
									type="button"
									className="pill-btn danger"
									disabled={saving}
									onClick={handleDelete}
								>
									Delete
								</button>
							)}
							<button type="submit" className="pill-btn" disabled={saving}>
								{saving ? 'Saving…' : 'Save'}
							</button>
						</div>
					</form>
				)}
			</div>
		</div>
	);
}
