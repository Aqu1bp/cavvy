# Offline dictation

Open **Dictate** beside the message box. Choose **Record** for live speech or **Audio file** for a voice note, meeting or video with an audio track. The words appear in a separate editor. Make corrections while more speech comes in. Cavvy may revise the last few words as it hears the rest of a sentence. Editing protects your changes from those revisions. **Stop** ends recording and lets the last words arrive. **Keep text** stops transcription early and keeps the words already shown. **Insert** puts the reviewed text at the cursor or replaces the selection. **Cancel** leaves the original message as it was.

The audio stays out of message attachments. Once inserted, the text behaves like anything else you type. Check names, dates, numbers and who said what before you press **Send**. The transcript doesn't label speakers. If Compact shows a time to check, review that part of the recording for missing words.

## Set up once

This build requires a matching, separately supplied model pack. The public repository and the app download contain no trained weights. Keep the installation on local storage. Choosing a file from an online storage provider may require that provider to download it.

- **Apple silicon Mac** — In the desktop app choose or drop the entire `LocalSpeech` folder. Keep it in place. Choose **Accuracy** or **Compact**. You can drop a recording into the editor. The browser version doesn't have these controls.
- **iPhone and iPad** — Put `Mobile/Compact.cavvyspeech` in Files, then choose **Import Compact**. The app checks the file before replacing an existing model. If you haven't paired a Mac, open **Draft offline** on the first screen. If your paired Mac is offline, open **New session** and tap **Dictate**. After import, Compact works in both cases.

For voice notes on iPhone or iPad, try M4A, WAV, MP3 or an MP4 with an audio track. The importer also reads WebM notes with a mono or stereo Opus track and one packet per block. If a file won’t open, export it as M4A or WAV on your device. Cavvy uses the first audio track.

Cavvy asks for microphone access when you record. You can still use files if you decline. Keep the app visible during capture. Stop before switching away. If a recording stops unexpectedly, review the words already shown before resuming.

## Language, quiet speech and corrections

**Automatic** can pick up a language change across a pause. For a short clip or a language the model keeps misidentifying, choose the spoken language. A switch inside a continuous phrase can be missed. If it drops a whisper, try **Quiet speech** and check that pauses haven't turned into extra words.

Open **Vocabulary** on the Mac or **Dictation options → Vocabulary** on mobile. Enter what the model writes and the spelling you prefer. If you just corrected a word in recent speech, choose the suggested change to fill in both fields. Only **Save** adds a rule for future speech on that device. Corrections match whole words, including in languages such as Japanese or Thai where a name may have no spaces around it. If the word breaks are ambiguous, save a longer phrase. To update a correction, enter the same phrase with the new spelling. Each device holds up to 128 corrections. Remove a rule with its × on Mac or swipe left on mobile. Use **Undo** to reverse a change.

On iPhone and iPad, **Dictation options → Copy transcript** copies a finished draft to that device’s clipboard and keeps the editor open.

## Optional Mac features

Open **Dictation settings** in the Mac editor. Both switches start off and expire when Cavvy quits.

- **⇧⌥⌘D** opens a draft from another app. Start recording explicitly, review the result, then **Copy** it.
- To use Accuracy from a paired iPhone or iPad, allow paired devices in that panel. On the phone or tablet, tap **On device**, pick the named Mac, choose a source and confirm the transfer. If two Macs share a name, give each a distinct name in **Settings → Machines** first. Only confirm if you want that Mac to receive the audio. You can stop sharing on the Mac. The next recording defaults to the device again.

The ordinary pairing connection exchanges a request and temporary connection details. Audio and returned words use a separate, direct connection. Both devices need a reachable local IPv4 network for this option. If it can't connect, check the network or choose Compact on the device. There's no automatic switch to another recognizer or cloud service.
