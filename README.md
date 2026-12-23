# Auto Mod Builder

The GitHub Pages site is a project homepage. To use the interactive builder, deploy the Node web
service with the included Render Blueprint. Once deployed, upload a Minecraft mod **source project**
as a ZIP or select its source folder. The website sends
it to a temporary branch in the service operator's private GitHub workspace, starts a GitHub
Actions build, shows the run's elapsed time and step-based progress, and lets you download the
artifact ZIP containing the built JAR. Visitors sign in with GitHub to identify their build session;
they do not need access to the private workspace repository.

The website does not claim to build every mod: the first version supports Gradle-based Java
projects, including common Fabric, Quilt, Forge, and NeoForge layouts when their own build
configuration is valid. A prebuilt mod JAR is not source code and cannot be rebuilt by this service.

For a visual walkthrough, see the [Render and GitHub setup guide](./setup-guide.svg).

## What website visitors need

Visitors need a GitHub account to sign in, but do not need to create a repository, install the app,
or receive access to the service operator's private workspace.

The GitHub Pages URL is only a project homepage. The interactive builder runs at the Render service
URL created during deployment.

## Private build workspace

The `AutoModBuilder` repository is public, so it must not be used as the build workspace:
uploaded source branches would be public. `AutoModBuilder3` is currently public and empty, so it
must be made private and have `.github/workflows/build.yml` on its default branch before it can be
used. Alternatively, create a separate private workspace repository and add that workflow.

Install the GitHub App **only on the private workspace repository**. The app needs **Contents: read
and write** and **Actions: read and write**. The server further restricts each installation token
to the configured workspace repository.

Uploaded source is committed to a temporary branch in the operator's private repository. The
operator and GitHub can access that source; other website visitors cannot browse the repository or
other users' builds. The page asks each visitor to confirm this before upload. The temporary source
branch is removed after the website observes build completion; if the visitor closes the page
during a build, the operator may need to remove that branch manually.

## Deploy the website on Render

The included [render.yaml](render.yaml) describes a Node web service. To deploy:

1. Make `AutoModBuilder3` private, then add this repository's
   `.github/workflows/build.yml` to its default branch. Alternatively, create a different private
   workspace repository and add the workflow there.
2. Create a GitHub App under **Settings → Developer settings → GitHub Apps**.
   - Use `https://beirdkhitaek-dot.github.io/AutoModBuilder/` as the Homepage URL while setting up.
   - Enable user authorization and set its callback URL to
     `https://YOUR-SERVICE.onrender.com/api/auth/callback` after Render gives you the service URL.
   - Set repository permissions to Contents (read/write) and Actions (read/write).
   - Record the App ID, client ID, and client secret, then generate a private key.
3. Install the app on the chosen private workspace repository only. Do not install it on all
   repositories.
4. In Render, create a Blueprint from this repository and set:
   - `PUBLIC_ORIGIN`: the deployed website origin, for example `https://YOUR-SERVICE.onrender.com`
   - `GITHUB_WORKSPACE_OWNER`: `beirdkhitaek-dot`
   - `GITHUB_WORKSPACE_REPOSITORY`: `AutoModBuilder3` (or the private workspace you chose)
   - `GITHUB_APP_CLIENT_ID`: the app's client ID
   - `GITHUB_APP_CLIENT_SECRET`: the app's client secret
   - `GITHUB_APP_ID`: `6355428` (the numeric ID you provided)
   - `GITHUB_APP_PRIVATE_KEY`: the private key generated for the GitHub App
   - `SESSION_SECRET`: a fresh random secret of at least 32 bytes
5. In GitHub App settings, update the Homepage URL to the Render service URL and set the callback
   URL to `https://YOUR-SERVICE.onrender.com/api/auth/callback`.
6. Open the website, sign in with GitHub, and upload a Gradle mod ZIP or choose its source folder.

GitHub sign-in is used only to identify the visitor; the visitor's OAuth token is not stored in the
session. The server uses a short-lived GitHub App installation token to access the configured
private workspace. That token and the App private key are never passed to a Gradle build. The
visitor's build-status and artifact requests use a signed, user-bound access token. The server
temporarily holds uploaded files while preparing the branch and removes those temporary files after
the upload.

## Local development

```sh
cd server
npm ci
```

Set the environment variables above (`PUBLIC_ORIGIN=http://localhost:3000` for local work), then
run:

```sh
npm start
```

Run the focused checks with `npm test` from the `server` directory.

## Build progress and limits

- The elapsed timer measures time since the GitHub Actions run started.
- The displayed percentage is an estimate based on completed workflow steps. GitHub does not expose
  the Gradle compiler's internal percentage.
- Uploads are limited to 25 MB; expanded source is limited to 100 MB and 1,000 files.
- The workflow chooses a Java baseline from the detected Minecraft version. Unusual projects may
  need changes to their own Gradle configuration.
- Successful JAR artifacts are retained by GitHub Actions for 14 days.
- The website removes the temporary source branch when it observes the run finish. If the browser is
  closed during a build, the service operator may need to remove that branch from the private
  workspace repository manually.
- GitHub Actions usage, concurrency, and artifact limits still apply.
- Each signed-in GitHub account is limited to three uploads per hour. Build-access tokens are bound
  to the account that started the build and expire after 14 days.

## Security note

Gradle build scripts execute arbitrary project code. Builds run on GitHub-hosted runners with a
read-only `GITHUB_TOKEN`, no app credentials, and checkout credential persistence disabled. The
service operator can access uploaded source in their private workspace; visitors must acknowledge
this before uploading. Keep the workspace repository private and install the app only on that
repository.

## License

MIT
