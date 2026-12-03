# dsh-windows-dictation

> Speak instead of typing, and let the answer talk back: a mic button that starts Windows voice typing, and a speaker that reads the final answer.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![DSH Plugin Hub](https://img.shields.io/badge/listed%20on-dsh--plugin.org-0e7490)](https://dsh-plugin.org/)

![The mic and speaker buttons in the composer](https://raw.githubusercontent.com/makhukovdima-creator/dsh-windows-dictation/main/docs/preview.png)

## What changes after installing

- **A mic button in the composer.** One click starts the Windows voice typing bar (the same `Win+H` the OS uses) and focuses the composer, so dictation lands straight into the message. When you stop talking, the text is sent automatically after a pause — hands stay off the keyboard.
- **A speaker button next to it.** Turn it on and the final assistant message of every turn is read aloud, chunked and played in order. Esc stops the playback mid-sentence. The switch is per-installation and survives a restart.
- **A live status.** While dictating, the button says so and offers Esc to stop; a health panel reports the active engine, the installed voice, whether Python is available, and the last error — instead of failing silently.

## Requirements

- **Windows 10 or 11.** Everything here rides on OS pieces: voice typing (`Win+H`), SAPI voices and PowerShell.
- **Dictation** needs nothing else — Windows voice typing is part of the OS.
- **Spoken replies** work with either engine:
  - **local SAPI voice** (e.g. *Microsoft Irina ru-RU*), nothing to install, fully offline;
  - **neural `edge` voice**, which needs Python 3 with the `edge-tts` package (`pip install edge-tts`).

## Install

```bash
dsh plugin --profile web add dsh-windows-dictation
```

Use your profile name instead of `web` (`desktop` for the desktop application). From source:

```bash
dsh plugin --profile web add github:makhukovdima-creator/dsh-windows-dictation
```

Reload the page or restart the host after the first install.

## Privacy

- **Dictation never leaves the machine by this plugin.** It only sends the `Win+H` hotkey; the operating system owns the microphone and turns speech into text. The text is inserted into the composer, exactly as if you typed it.
- **Spoken replies depend on the engine.** The local SAPI voice synthesises on your machine. The `edge` engine sends the text of the answer to Microsoft's online text-to-speech service to get the audio back — choose the local voice if that matters to you.
- **Settings** live in `~/.dsh/voice/<profile>.json` (enabled flag, engine, voice name). Temporary audio files are written under the system temp directory and removed after playback.
- **No telemetry** goes to the plugin author, and the plugin talks to no server of its own.

## Compatibility

DeepSeek Harness 0.2.x (Web host and desktop app), Node 20 or newer. Windows only: on other platforms the host half reports `not windows` and the buttons stay inert.

## Category

UI & Experience → Interaction.

## По-русски

Кнопка-микрофон в поле ввода запускает голосовой ввод Windows (Win+H) и после паузы сама отправляет надиктованное. Рядом переключатель озвучки: последний ответ ассистента читается вслух, Esc останавливает. Локальный голос SAPI работает без интернета, нейросетевой `edge` требует Python и `edge-tts`. Панель состояния показывает движок, голос, наличие Python и последнюю ошибку.

---

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

## License

[MIT](LICENSE)
