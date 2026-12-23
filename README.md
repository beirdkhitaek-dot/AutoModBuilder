# Auto Mod Builder

A simple GitHub template that **automatically builds Fabric (and some Quilt) mods**.

See the [project homepage](index.html), or publish it with GitHub Pages by selecting
the repository root as the Pages source.

## How to use

### Method 1 – Use this template

1. Click **Use this template** → create your own repository
2. Delete the `example-mod` folder (or replace it with your real mod source)
3. Put your mod source code in the root (or keep the normal Fabric structure)
4. Push to GitHub
5. Go to the **Actions** tab → the workflow will run automatically
6. When it finishes, download the jar from **Artifacts**

### Method 2 – Manual trigger

1. Go to **Actions** → **Auto Build Fabric Mod**
2. Click **Run workflow** and optionally enter a Minecraft version override
3. Wait for the green check
4. Download the jar from Artifacts

## What it supports

| Feature                    | Status          |
|---------------------------|-----------------|
| Fabric Loom projects      | Yes             |
| Auto Minecraft version    | Yes (best effort) |
| Manual override           | Yes             |
| Quilt                     | Partial         |
| Forge / NeoForge          | Not yet         |
| Completely broken projects| No              |

Build failures now fail the workflow instead of producing a misleading green run.
The manual Minecraft version override is passed to Gradle as
`-Pminecraft_version=<version>`.

## Requirements for best results

Your mod should have:

- `build.gradle` or `build.gradle.kts`
- `gradle.properties` (with `minecraft_version=...`)
- `src/main/resources/fabric.mod.json`
- Gradle wrapper (`gradlew`) is recommended

## Limitations

- Cannot magically fix every broken or non-standard project
- Very large mods may hit the free GitHub Actions time/RAM limits
- Private dependencies or login-required downloads will fail

## License

MIT – free to use and modify.
