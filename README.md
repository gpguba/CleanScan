# CleanScan

Ad-free document scanner for Android, in the spirit of CamScanner: no ads, no watermarks, no account wall and no tracking.

## Download

Latest APK: https://github.com/gpguba/CleanScan/releases/latest/download/CleanScan.apk

Each push to `main` makes GitHub Actions build a signed APK and publish it as a release. Needs Android 10 or newer.

## Features

- **Live edge detection** in the camera, with optional auto-capture when the page is steady. Single or batch mode, plus a torch toggle.
- **Auto-crop with perspective correction.** Drag the corners or edges with a magnifier, or use Auto or Whole page. The real page proportions are recovered, and A4, Letter and ID-card shapes snap.
- **Filters:** Magic Color (removes shadows and whitens the paper), Lighten, Grayscale, B&W and Ink saver, with brightness and contrast controls.
- **Multi-page documents.** Add pages from the camera or gallery, drag to reorder, rotate, re-crop or re-filter any page later (the original photo is kept), and delete pages.
- **Offline OCR** (ML Kit, bundled model). Copy or share the text, and search all your documents by their content.
- **PDF export** to Fit, A4 or Letter page sizes, with an optional *searchable* hidden text layer. Share it, save it to Downloads › CleanScan, open it, or save it to Google Drive › CleanScan.
- **JPG export** to Pictures › CleanScan, or share pages as images.
- **"Share › CleanScan"** from Gallery, WhatsApp, Files and other apps.
- **Google sign-in and Drive sync.** Scans are kept in the hidden app folder of *your own* Drive, so they appear on any Android device where you sign in with the same account. Edits, renames and deletions sync both ways.

## Google sign-in setup (one time)

Google only lets an app use Drive after the app is registered in a Google Cloud project. This takes about 5 minutes:

1. Open https://console.cloud.google.com/ and create a project (for example "CleanScan").
2. Go to **APIs & Services › Library**, search for **Google Drive API** and click **Enable**.
3. Go to **Google Auth Platform**, click **Get started**, enter the app name `CleanScan` and your email, and choose **External**.
4. Go to **Google Auth Platform › Audience** and add your Google account under **Test users**. Alternatively, press **Publish app**. Both scopes this app uses (`drive.appdata` and `drive.file`) are classed by Google as non-sensitive. If the app keeps asking you to sign in again after a week, publish it.
5. Go to **Google Auth Platform › Clients**, click **Create client** and fill in:
   - Application type: **Android**
   - Package name: `com.gerf.cleanscan`
   - SHA-1 certificate fingerprint: `47:71:7F:8B:00:92:D9:69:71:7B:52:2E:8B:BB:D1:E3:8A:CA:0C:D0`
6. Wait a few minutes. Then open CleanScan › Settings › **Sign in with Google**.

The SHA-1 is the fingerprint of `app/cleanscan.keystore`. That key stays in the repo so every build installs over the previous one and keeps working with the same OAuth client. It isn't a secret, and it shouldn't be reused for anything else.

If sign-in shows *DEVELOPER_ERROR 10*, the package name or SHA-1 in step 5 doesn't match, or Google hasn't applied the change yet.

## How sync works

All synced data lives in the Drive appDataFolder, which only this app can see:

- `d_<doc>.json` holds the document: name, page order, crop corners, filter, rotation and OCR text.
- `i_<doc>_<page>_o.jpg` is the original photo, so other devices can re-crop.
- `i_<doc>_<page>_<version>.jpg` is the processed scan.

Each document is merged last-writer-wins on its modified time. Deletions sync as tombstones, and images that no document uses any more are removed. "Save to Google Drive" on a PDF writes a normal, visible file to *My Drive › CleanScan*.

## Layout

- `app/src/main/assets/`: the whole app UI
  - `engine.js`: edge detection (colour Canny + oriented Hough + region fallback), perspective warp, aspect-ratio recovery, scan filters and the PDF writer. Pure JS with no dependencies.
  - `app.js`: screens and flows; `db.js`: IndexedDB storage; `drive.js`: Drive client and sync
- `app/src/main/java/.../MainActivity.java`: WebView host. It serves the assets from a private https origin and bridges the camera permission, photo picker, save/share, ML Kit OCR and Google authorization.
- `FilesProvider.java`: hands exported files to other apps.
- The CI writes the result of each build and the tail of its log to the `ci-status` branch.
