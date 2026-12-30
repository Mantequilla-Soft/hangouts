import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useHangoutsContext } from '../../context/HangoutsContext.js';
import type { BoostConfig } from '@snapie/hangouts-core';
import {
  alertSettings,
  boostPresets,
  boostSpeechText,
  DEFAULT_BOOST_PRESETS,
  DEFAULT_GOAL_POSITION,
  GOAL_POSITIONS,
  MAX_BOOST_PRESETS,
  parsePresetsInput,
  readBoostGoal,
  tiersEnabled,
  type BoostAlertSettings,
  type BoostRoomConfig,
  type GoalPosition,
} from '../../lib/boostGoals.js';

import { playBoostChime, speakBoost } from '../../lib/boostChime.js';
import { readAloudOn, saveLocalReadAloud } from '../../lib/pointsShop.js';
import { shopLabels, type ShopLabels } from '../../lib/shopLabels.js';
import { StudioSubtabs, type StudioSubtab } from './StudioSubtabs.js';
import { BoostHistoryList } from './BoostHistoryPanel.js';

const GOAL_POSITION_LABELS: Record<GoalPosition, string> = {
  bottom: 'Bottom',
  top: 'Top',
  'top-right': 'Small, top right',
  'bottom-right': 'Small, bottom right',
  'bottom-left': 'Small, bottom left',
};

/** The panel's sub-tabs: the goal first, the history only in the studio. */
type BoostSubtab = 'goal' | 'history' | 'alerts' | 'amounts';

/** What PATCH /rooms/:name/boost takes. */
export interface BoostSettingsUpdate {
  enabled?: boolean;
  minBoostUsd?: number;
  creatorPayoutAccount?: string;
  /** null removes the goal. */
  goal?: { title: string; targetHbd: number; position?: GoalPosition } | null;
  tiers?: boolean;
  alerts?: BoostAlertSettings;
  /** [] goes back to the default amounts. */
  presets?: number[];
}

async function patchBoostConfig(
  apiBaseUrl: string,
  sessionToken: string | null,
  roomName: string,
  config: BoostSettingsUpdate,
): Promise<BoostRoomConfig> {
  const res = await fetch(`${apiBaseUrl}/rooms/${encodeURIComponent(roomName)}/boost`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
    },
    body: JSON.stringify(config),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { message?: string };
    throw new Error(err.message || `Save failed (${res.status})`);
  }
  const data = await res.json() as { boost: BoostRoomConfig };
  return data.boost;
}

interface Props {
  roomName: string;
  /** The room's boost block as stored (old fields and the goal / tiers /
   *  alerts / presets). */
  currentConfig: BoostConfig | BoostRoomConfig | undefined;
  onClose: () => void;
  onSaved: (config: BoostRoomConfig) => void;
  /** In a panel of the host's page (the studio's Boosts tab) rather than a
   *  floating dialog: no close button, Escape or outside click, it stays
   *  open after saving, and it has a History tab (BoostHistoryList). */
  embedded?: boolean;
  /** The payout account is shown but not sent (the OBS dock: its link may
   *  change the settings, never where the money goes). */
  payoutLocked?: boolean;
  /** The points shop's text (the read-aloud setting), see ShopLabels. */
  shopLabels?: Partial<ShopLabels>;
}

export function BoostSettingsPanel({ roomName, currentConfig, onClose, onSaved, embedded = false, payoutLocked = false, shopLabels: shopLabelsProp }: Props) {
  const SL = shopLabels(shopLabelsProp);
  const { apiClient, apiBaseUrl } = useHangoutsContext();
  const panelRef = useRef<HTMLDivElement>(null);
  const goal = readBoostGoal(currentConfig);
  const alerts = alertSettings(currentConfig);

  const [enabled, setEnabled] = useState(currentConfig?.enabled ?? true);
  const [minUsd, setMinUsd] = useState(
    currentConfig?.minBoostUsd !== undefined ? String(currentConfig.minBoostUsd) : '0',
  );
  const [payoutAccount, setPayoutAccount] = useState(currentConfig?.creatorPayoutAccount ?? '');
  const [goalTitle, setGoalTitle] = useState(goal?.title ?? '');
  const [goalTarget, setGoalTarget] = useState(goal ? String(goal.targetHbd) : '');
  const [goalPosition, setGoalPosition] = useState<GoalPosition>(goal?.position ?? DEFAULT_GOAL_POSITION);
  const [tiers, setTiers] = useState(tiersEnabled(currentConfig));
  const [sound, setSound] = useState(alerts.sound);
  const [tts, setTts] = useState(alerts.tts);
  const [ttsMin, setTtsMin] = useState(String(alerts.ttsMinHbd));
  // Points shop read-aloud messages (alerts.readAloud, default on).
  const [readAloud, setReadAloud] = useState(readAloudOn(alerts));
  // The server answered without the field: it does not store it (yet), so the
  // choice lives in this browser only (lib/pointsShop.ts readAloudOn).
  const [readAloudLocal, setReadAloudLocal] = useState(false);
  const [presets, setPresets] = useState(boostPresets(currentConfig).join(', '));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [tab, setTab] = useState<BoostSubtab>('goal');
  const tabs: StudioSubtab<BoostSubtab>[] = [
    { id: 'goal', label: 'Goal' },
    ...(embedded ? [{ id: 'history' as const, label: 'History' }] : []),
    { id: 'alerts', label: 'Alerts' },
    { id: 'amounts', label: 'Amounts' },
  ];

  useEffect(() => {
    if (embedded) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const onDoc = (e: MouseEvent) => {
      if (panelRef.current && !e.composedPath().includes(panelRef.current)) onClose();
    };
    document.addEventListener('keydown', onKey);
    setTimeout(() => document.addEventListener('click', onDoc), 0);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onDoc);
    };
  }, [onClose, embedded]);

  const tryAlert = useCallback(() => {
    if (sound) playBoostChime('boost', 2);
    if (tts) speakBoost(boostSpeechText({ sender: 'badadib', amount: '5.000', asset: 'HBD', message: 'This is how a boost sounds.' }));
  }, [sound, tts]);

  const save = useCallback(async () => {
    const parsed = parseFloat(minUsd);
    if (!Number.isFinite(parsed) || parsed < 0) { setError('Enter a valid minimum (0 = no minimum)'); return; }

    // An empty goal amount removes the goal; a title alone is not a goal.
    let goalUpdate: BoostSettingsUpdate['goal'] = null;
    if (goalTarget.trim()) {
      const target = parseFloat(goalTarget);
      if (!Number.isFinite(target) || target <= 0) { setError('Enter a goal amount above 0, or leave it empty for no goal'); return; }
      goalUpdate = { title: goalTitle.trim(), targetHbd: target, position: goalPosition };
    }

    const ttsMinNum = parseFloat(ttsMin);
    if (!Number.isFinite(ttsMinNum) || ttsMinNum < 0) { setError('Enter a valid minimum for reading boosts aloud'); return; }

    const presetList = parsePresetsInput(presets);
    if (presetList === null) { setError('Preset amounts must be numbers above 0, separated by commas'); return; }
    if (presetList.length > MAX_BOOST_PRESETS) { setError(`At most ${MAX_BOOST_PRESETS} preset amounts`); return; }
    // The defaults, unchanged, are stored as "use the defaults" ([]), so a
    // later change of the SDK's defaults reaches this room too.
    const sameAsDefault = presetList.length === DEFAULT_BOOST_PRESETS.length
      && [...presetList].sort((a, b) => a - b).every((n, i) => n === DEFAULT_BOOST_PRESETS[i]);

    setSaving(true);
    setError(null);
    try {
      const boost = await patchBoostConfig(
        apiBaseUrl,
        apiClient.getSessionToken(),
        roomName,
        {
          enabled,
          minBoostUsd: parsed,
          ...(payoutLocked ? {} : { creatorPayoutAccount: payoutAccount.trim() || undefined }),
          goal: goalUpdate,
          tiers,
          alerts: { sound, tts, ttsMinHbd: ttsMinNum, readAloud },
          presets: sameAsDefault ? [] : presetList,
        },
      );
      saveLocalReadAloud(readAloud);
      setReadAloudLocal(typeof (boost?.alerts as { readAloud?: unknown } | undefined)?.readAloud !== 'boolean');
      onSaved(boost);
      setSaved(true);
      if (embedded) setTimeout(() => setSaved(false), 2500);
      else setTimeout(onClose, 1200);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }, [apiBaseUrl, apiClient, roomName, enabled, minUsd, payoutAccount, goalTitle, goalTarget, goalPosition, tiers, sound, tts, ttsMin, readAloud, presets, onSaved, onClose, embedded, payoutLocked]);

  const panel = (
    <div
      className={`hh-boost-settings${embedded ? ' hh-boost-settings--embedded' : ''}`}
      ref={panelRef}
      role={embedded ? 'region' : 'dialog'}
      aria-label="Boost settings"
    >
      {!embedded && (
        <div className="hh-boost-settings__header">
          <span><span className="hh-boost-settings__icon" aria-hidden="true">⚙️</span> Boost settings</span>
          <button className="hh-boost-settings__close" onClick={onClose} aria-label="Close">✕</button>
        </div>
      )}
      <StudioSubtabs tabs={tabs} active={tab} onChange={setTab} label="Boosts" />
      {tab === 'history' ? (
        <div className="hh-boost-settings__history">
          <BoostHistoryList />
        </div>
      ) : (
      <div className="hh-boost-settings__body">
        {tab === 'goal' && (
          <>
            <label className="hh-boost-settings__row">
              <span>Enable boosts</span>
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                disabled={saving}
              />
            </label>
            <div className="hh-boost-settings__section">
              <span className="hh-boost-settings__hint">
                Viewers see a bar filling up with the boosts paid to you on this stream. HIVE boosts count at their HBD value when they arrive. Leave the amount empty for no goal.
              </span>
              <label className="hh-boost-settings__field">
                <span className="hh-boost-settings__label">What it's for</span>
                <input
                  className="hh-boost-settings__input"
                  type="text"
                  maxLength={80}
                  placeholder="A new mic"
                  value={goalTitle}
                  onChange={(e) => setGoalTitle(e.target.value)}
                  disabled={saving}
                />
              </label>
              <label className="hh-boost-settings__field">
                <span className="hh-boost-settings__label">Goal amount (HBD)</span>
                <input
                  className="hh-boost-settings__input"
                  type="number"
                  min="0"
                  step="0.001"
                  placeholder="50"
                  value={goalTarget}
                  onChange={(e) => setGoalTarget(e.target.value)}
                  disabled={saving}
                />
              </label>
              <label className="hh-boost-settings__field">
                <span className="hh-boost-settings__label">Where viewers see it</span>
                <select
                  className="hh-boost-settings__input"
                  value={goalPosition}
                  onChange={(e) => setGoalPosition(e.target.value as GoalPosition)}
                  disabled={saving}
                >
                  {GOAL_POSITIONS.map((p) => <option key={p} value={p}>{GOAL_POSITION_LABELS[p]}</option>)}
                </select>
              </label>
            </div>
          </>
        )}
        {tab === 'alerts' && (
          <>
            <div className="hh-boost-settings__section">
              <span className="hh-boost-settings__section-title">In the studio</span>
              <label className="hh-boost-settings__row">
                <span>Play a sound for each boost</span>
                <input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)} disabled={saving} />
              </label>
              <label className="hh-boost-settings__row">
                <span>Read boosts aloud</span>
                <input type="checkbox" checked={tts} onChange={(e) => setTts(e.target.checked)} disabled={saving} />
              </label>
              {tts && (
                <label className="hh-boost-settings__field">
                  <span className="hh-boost-settings__label">Read aloud from (HBD)</span>
                  <input
                    className="hh-boost-settings__input"
                    type="number"
                    min="0"
                    step="0.01"
                    value={ttsMin}
                    onChange={(e) => setTtsMin(e.target.value)}
                    disabled={saving}
                  />
                </label>
              )}
              <label className="hh-boost-settings__row">
                <span>{SL.readAloudToggle}</span>
                <input type="checkbox" checked={readAloud} onChange={(e) => setReadAloud(e.target.checked)} disabled={saving} />
              </label>
              <span className="hh-boost-settings__hint">{SL.readAloudHint}</span>
              {readAloudLocal && <span className="hh-boost-settings__hint" role="status">{SL.readAloudLocalOnly}</span>}
              <span className="hh-boost-settings__hint">Boost sounds and boosts read aloud play on this device, not in the stream.</span>
              {(sound || tts) && (
                <button type="button" className="hh-btn hh-btn--secondary hh-btn--small hh-boost-settings__try" onClick={tryAlert}>
                  Try it
                </button>
              )}
            </div>
            <div className="hh-boost-settings__section">
              <span className="hh-boost-settings__section-title">On screen</span>
              <label className="hh-boost-settings__row">
                <span>Amount tiers</span>
                <input type="checkbox" checked={tiers} onChange={(e) => setTiers(e.target.checked)} disabled={saving} />
              </label>
              <span className="hh-boost-settings__hint">
                Bigger boosts stand out more and stay up longer: under 1 HBD 15 seconds, 1 to 5 HBD 30 seconds, 5 to 20 HBD 1 minute, 20 HBD and more 2 minutes. Off: every boost stays 30 seconds.
              </span>
            </div>
          </>
        )}
        {tab === 'amounts' && (
          <>
            <label className="hh-boost-settings__field">
              <span className="hh-boost-settings__label">Minimum to show on screen (USD)</span>
              <span className="hh-boost-settings__hint">Below this amount: host gets paid, message stays hidden. 0 = show all.</span>
              <input
                className="hh-boost-settings__input"
                type="number"
                min="0"
                step="0.01"
                placeholder="0.00"
                value={minUsd}
                onChange={(e) => setMinUsd(e.target.value)}
                disabled={saving}
              />
            </label>
            <label className="hh-boost-settings__field">
              <span className="hh-boost-settings__label">Preset amounts</span>
              <span className="hh-boost-settings__hint">
                {`The quick picks in the viewers' boost dialog, up to ${MAX_BOOST_PRESETS}, separated by commas. Empty: ${DEFAULT_BOOST_PRESETS.join(', ')}.`}
              </span>
              <input
                className="hh-boost-settings__input"
                type="text"
                inputMode="decimal"
                placeholder={DEFAULT_BOOST_PRESETS.join(', ')}
                value={presets}
                onChange={(e) => setPresets(e.target.value)}
                disabled={saving}
              />
            </label>
            <label className="hh-boost-settings__field">
              <span className="hh-boost-settings__label">Payout account (optional)</span>
              <span className="hh-boost-settings__hint">
                {payoutLocked
                  ? 'Hive account that receives the host share. Change it in the 3Speak studio.'
                  : 'Hive account that receives the host share. Defaults to your account.'}
              </span>
              <input
                className="hh-boost-settings__input"
                type="text"
                placeholder="your-hive-account"
                value={payoutAccount}
                onChange={(e) => setPayoutAccount(e.target.value)}
                disabled={saving || payoutLocked}
                readOnly={payoutLocked}
              />
            </label>
          </>
        )}

        {error && <p className="hh-boost-settings__error">{error}</p>}
        {saved && <p className="hh-boost-settings__saved">✓ Saved</p>}
      </div>
      )}
      {tab !== 'history' && (
      <div className="hh-boost-settings__footer">
        {!embedded && <button className="hh-btn hh-btn--secondary" onClick={onClose} disabled={saving}>Cancel</button>}
        <button className="hh-btn hh-btn--primary" onClick={save} disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
      )}
    </div>
  );
  return embedded ? panel : createPortal(panel, document.body);
}
