# Set up Sermon Assist

You do not need to know about computer files to use this. Selah does the choosing and the installing for you.

## One-time setup

1. Open **User Preferences** from the menu.
2. Choose **Experimental**, then find **Sermon Assist**.
3. Press **Set up Sermon Assist** once.
4. Wait while Selah installs the engine, downloads a small set of voice models, and measures which one actually keeps up. This can take several minutes on a slow connection; it is doing real benchmarks, not guessing from the model name.
5. When it says **Sermon Assist is set up**, it starts listening automatically with the largest measured model that keeps up. If your computer asks for microphone access, choose **Allow**.

You do **not** need to:

- download or unzip a file yourself;
- decide which program or model file to use;
- install a graphics driver or change computer settings;
- copy anything into a folder.

The microphone opens only because you pressed **Set up Sermon Assist**; nothing listens before that.

## What Selah downloads

Selah checks the computer first and picks the pieces that fit it.

- **On Windows or Linux with a suitable NVIDIA graphics card**, it installs the matching engine first, then compares two models: a small one (about 181 MB) and the larger turbo model (about 1.5 GB). The engine download can be up to about 685 MB; the two model downloads total roughly 1.7 GB.
- **On any other Windows or Linux computer**, it compares three small models (about 31 MB, 57 MB, and 181 MB) and keeps the largest that actually keeps up on that processor.
- **On a Mac**, there is no built-in local voice engine yet. Selah does not download a local engine or voice models there. You can use Sermon Assist with a cloud transcription service instead: choose the service in Settings and enter its key. Local support for Macs needs a future app update.

It never assumes a graphics card makes a model fast. The benchmark decides.

If Selah already finds an older engine on a graphics-card computer, it replaces it inside the app. You do not remove files or copy anything yourself.

Selah checks its engine downloads against published fingerprints. Not every voice model has a published fingerprint yet: for those, Selah saves a fingerprint the first time it downloads the model and checks every later download against it. If a download is damaged, nothing bad is installed and Selah tells you to try again.

Where audio goes: with a local engine, audio stays on this computer. With a cloud service, Selah tells you which service is active and asks for your permission before sending audio.

## If setup does not finish

1. Check that the computer is online.
2. Press **Try setup again**.
3. If it still fails, open **Details for tech support** and send that text to whoever looks after the computer. You do not need to act on it yourself.

## After setup

After setup, listening is already on with the measured model (or the cloud service you chose). Use **Stop microphone** to stop. On Windows and Linux, the benchmark card further down the settings page keeps the measurement visible and can re-run it when the computer changes. Selah never guesses that a graphics card made things faster.
