/**
 * Client half of the voice plugin.
 *
 * Two compact controls in the composer tool row, right after the model name:
 *   - mic: starts Windows voice typing (Win+H). While it is listening, the
 *     composer is watched and the message is submitted automatically once the
 *     dictation pauses — no send button needed;
 *   - speaker: voice mode — the final assistant message of each turn is read
 *     aloud by the Windows voice.
 */
window.__ModuleLoader__.load({
  id: 'dsh-windows-dictation',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const HOTKEY_ENDPOINT = '/plugin-api/windows-voice';
    const SPEAK_ENDPOINT = '/plugin-api/voice-speak';
    const LOG_ENDPOINT = '/plugin-api/voice-log';
    /** Dictation pauses this long after the last inserted text, then sends. */
    const AUTOSEND_MS = 3500;

    function trace(event, detail) {
      try {
        fetch(LOG_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event, detail }),
          keepalive: true,
        }).catch(() => {});
      } catch {
        // Diagnostics never break the UI.
      }
    }

    const CSS = [
      '.dsh-voice-group{display:flex;align-items:center;gap:2px;}',
      '.dsh-voice-btn{display:flex;align-items:center;justify-content:center;width:28px;height:28px;',
      'padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);',
      'cursor:pointer;}',
      '.dsh-voice-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dsh-voice-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}',
      '.dsh-voice-btn[data-busy="true"]{opacity:.5;cursor:default;}',
      '.dsh-voice-btn[data-active="true"]{color:var(--dsw-alias-brand-primary);}',
      '.dsh-voice-btn[data-active="true"]:hover{color:var(--dsw-alias-brand-primary);}',
      '.dsh-voice-pill{display:flex;align-items:center;gap:5px;height:26px;padding:0 8px;',
      'border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:transparent;',
      'color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1;',
      'cursor:pointer;-webkit-user-select:none;user-select:none;}',
      '.dsh-voice-pill:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dsh-voice-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}',
      '.dsh-voice-pill[data-on="true"]{color:var(--dsw-alias-brand-primary);',
      'border-color:var(--dsw-alias-brand-primary);}',
      '.dsh-voice-pill:disabled{opacity:.55;cursor:default;}',
      '.dsh-voice-pill__label{letter-spacing:.02em;}',
      '.dsh-voice-chip{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;',
      'border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);',
      'font:inherit;font-size:11px;line-height:1;cursor:pointer;white-space:nowrap;flex-wrap:nowrap;}',
      '.dsh-voice-chip:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dsh-voice-chip__dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary);',
      'animation:dsh-voice-pulse 1.2s ease-in-out infinite;}',
      '.dsh-voice-chip__hint{opacity:.7;}',
      '@keyframes dsh-voice-pulse{0%,100%{opacity:.35}50%{opacity:1}}',
    ].join('');

    function MicIcon() {
      return h(
        'svg',
        { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 9, y: 3, width: 6, height: 11, rx: 3, stroke: 'currentColor', strokeWidth: 1.7 }),
        h('path', {
          d: 'M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M8.5 21h7',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
        }),
      );
    }

    function SpeakerIcon({ muted }) {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M4 9.5v5h3.5L13 19V5L7.5 9.5z',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinejoin: 'round',
        }),
        muted
          ? h('path', {
              d: 'M16.5 9.5l5 5m0-5l-5 5',
              stroke: 'currentColor',
              strokeWidth: 1.8,
              strokeLinecap: 'round',
            })
          : h('path', {
              d: 'M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12',
              stroke: 'currentColor',
              strokeWidth: 1.7,
              strokeLinecap: 'round',
            }),
      );
    }

    const STATE_ENDPOINT = '/plugin-api/voice-state';
    const STOP_ENDPOINT = '/plugin-api/voice-stop';

    /** Listening is client-only state; the composer dock chip mirrors it. */
    const voiceStatus = (() => {
      let listening = false;
      const listeners = new Set();
      return {
        get: () => listening,
        set: (value) => {
          if (listening === value) return;
          listening = value;
          for (const listener of listeners) listener();
        },
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    })();

    function StatusChip() {
      const [listening, setListening] = React.useState(voiceStatus.get());
      const [playing, setPlaying] = React.useState(false);

      React.useEffect(() => voiceStatus.subscribe(() => setListening(voiceStatus.get())), []);

      React.useEffect(() => {
        let alive = true;
        const load = () => {
          fetch(STATE_ENDPOINT, { headers: { accept: 'application/json' }, cache: 'no-store' })
            .then((response) => response.json())
            .then((data) => {
              if (alive && data && data.ok) setPlaying(data.speaking === true);
            })
            .catch(() => {});
        };
        load();
        const timer = window.setInterval(load, 1200);
        return () => {
          alive = false;
          window.clearInterval(timer);
        };
      }, []);

      const stop = React.useCallback(() => {
        fetch(STOP_ENDPOINT, { method: 'POST', headers: { accept: 'application/json' } })
          .then(() => setPlaying(false))
          .catch(() => {});
      }, []);

      React.useEffect(() => {
        if (!playing) return undefined;
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          stop();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
      }, [playing, stop]);

      if (!listening && !playing) return null;

      const label = listening && playing ? 'Слушаю и говорю' : listening ? 'Слушаю…' : 'Говорю…';
      return h(
        'button',
        {
          type: 'button',
          className: 'dsh-voice-chip',
          title: playing ? 'Esc — остановить озвучку' : 'Идёт диктовка',
          onClick: playing ? stop : undefined,
          onMouseDown: (event) => event.preventDefault(),
        },
        h('span', { key: 'dot', className: 'dsh-voice-chip__dot' }),
        h('span', { key: 'label' }, label),
        playing ? h('span', { key: 'hint', className: 'dsh-voice-chip__hint' }, 'Esc') : null,
      );
    }

    function VoiceControls(props) {
      const sessionId = props && props.sessionId;
      const useInputHook = props && props.useInput;
      const inputActions = props && props.inputActions;
      const draft = useInputHook
        ? useInputHook((state) => (state && typeof state.draft === 'string' ? state.draft : ''))
        : '';
      const phase = useInputHook
        ? useInputHook((state) => (state && typeof state.phase === 'string' ? state.phase : ''))
        : '';

      const [busy, setBusy] = React.useState(false);
      const [speaking, setSpeaking] = React.useState(false);
      const [toggling, setToggling] = React.useState(false);
      const [listening, setListening] = React.useState(false);
      const listeningRef = React.useRef(false);
      const baselineRef = React.useRef('');
      const timerRef = React.useRef(null);

      React.useEffect(() => {
        voiceStatus.set(listening);
      }, [listening]);

      React.useEffect(() => {
        let alive = true;
        const query = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '';
        const load = () => {
          fetch(SPEAK_ENDPOINT + query, { headers: { accept: 'application/json' }, cache: 'no-store' })
            .then((response) => response.json())
            .then((data) => {
              if (alive && data && data.ok) setSpeaking(data.enabled === true);
            })
            .catch(() => {});
        };
        load();
        const timer = window.setInterval(load, 5000);
        window.addEventListener('focus', load);
        return () => {
          alive = false;
          window.clearInterval(timer);
          window.removeEventListener('focus', load);
        };
      }, [sessionId]);

      // Submit automatically once dictation stops inserting text.
      React.useEffect(() => {
        if (!listeningRef.current) return undefined;
        if (!draft) {
          listeningRef.current = false;
          setListening(false);
          return undefined;
        }
        if (draft === baselineRef.current) return undefined;
        trace('draft', { len: draft.length });
        if (timerRef.current) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (!listeningRef.current) return;
          listeningRef.current = false;
          setListening(false);
          const canSubmit = Boolean(inputActions && typeof inputActions.submit === 'function');
          trace('timer', { len: draft.length, canSubmit, phase });
          if (canSubmit) {
            try {
              inputActions.submit();
              trace('submitted', { phase });
            } catch (error) {
              trace('submit-error', String(error));
            }
          }
        }, AUTOSEND_MS);
        return () => {
          if (timerRef.current) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
        };
      }, [draft, inputActions]);

      React.useEffect(() => {
        trace('mount', {
          input: Boolean(useInputHook),
          actions: Boolean(inputActions),
          submit: Boolean(inputActions && typeof inputActions.submit === 'function'),
        });
      }, []);

      React.useEffect(
        () => () => {
          if (timerRef.current) window.clearTimeout(timerRef.current);
        },
        [],
      );

      const toggleVoice = async () => {
        if (toggling) return;
        setToggling(true);
        const next = !speaking;
        try {
          const response = await fetch(SPEAK_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ enabled: next, sessionId }),
          });
          const data = await response.json();
          if (data && data.ok) setSpeaking(data.enabled === true);
        } catch {
          // Keep the previous state when the host is unreachable.
        } finally {
          setToggling(false);
        }
      };

      const postHotkey = async () => {
        // Win+H only works with a text field focused: put the caret back into
        // the composer before asking the system to dictate.
        try {
          const editor = document.querySelector('[data-lexical-editor="true"]');
          if (editor && typeof editor.focus === 'function' && document.activeElement !== editor) {
            editor.focus();
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
        } catch {
          // Focus is best-effort; the dictation bar reports its own problem.
        }
        try {
          await fetch(HOTKEY_ENDPOINT, { method: 'POST', headers: { accept: 'application/json' } });
        } catch {
          // The system dictation bar is the only feedback the host can give.
        }
      };

      const onMic = async () => {
        trace('click', { listening: listeningRef.current, draft: draft.length });
        setBusy(true);
        try {
          if (listeningRef.current) {
            listeningRef.current = false;
            setListening(false);
            trace('disarm');
            if (timerRef.current) {
              window.clearTimeout(timerRef.current);
              timerRef.current = null;
            }
          } else {
            baselineRef.current = draft;
            listeningRef.current = true;
            setListening(true);
            trace('arm', { baseline: draft.length });
          }
          await postHotkey();
        } finally {
          setBusy(false);
        }
      };

      const micTitle = listening
        ? 'Слушаю — отправлю сам, когда договоришь'
        : 'Голосовой ввод Windows (Win+H), с автоотправкой';

      return h(
        'div',
        { className: 'dsh-voice-group' },
        h('style', { key: 'style' }, CSS),
        h(
          'button',
          {
            key: 'mic',
            type: 'button',
            className: 'dsh-voice-btn',
            title: micTitle,
            'aria-label': micTitle,
            'aria-pressed': listening,
            'data-busy': busy,
            'data-active': listening,
            disabled: busy,
            onMouseDown: (event) => event.preventDefault(),
            onClick: onMic,
          },
          h(MicIcon, { key: 'icon' }),
        ),
        h(
          'button',
          {
            key: 'speaker',
            type: 'button',
            className: 'dsh-voice-pill',
            title: speaking ? 'Озвучка включена — нажми, чтобы выключить' : 'Озвучка выключена — нажми, чтобы включить',
            'aria-label': 'Озвучка ответов',
            'aria-pressed': speaking,
            'data-on': speaking,
            disabled: toggling,
            onMouseDown: (event) => event.preventDefault(),
            onClick: toggleVoice,
          },
          h(SpeakerIcon, { key: 'icon', muted: !speaking }),
          h('span', { key: 'label', className: 'dsh-voice-pill__label' }, speaking ? 'вкл' : 'выкл'),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.activity', () =>
          ctx.slots.register({ name: 'conversation.input.activity' }, VoiceControls),
        );
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'voice-status', order: 1 },
            StatusChip,
          ),
        );
      },
    };
  },
});
