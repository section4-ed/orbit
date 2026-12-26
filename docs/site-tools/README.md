# Publishing Orbit’s website

The [Pages workflow](../../.github/workflows/pages.yml) uploads only `docs/site`. Set the repository’s Pages source to GitHub Actions when the organization permits it. Run the workflow on the public main branch after restoring access. A deployment needs an anonymous check even when local tests pass.

Verify these destinations from a signed-out browser. Keep the paths stable for previously installed apps and older links.

- [Home](https://section4-ed.github.io/orbit/)
- [Privacy](https://section4-ed.github.io/orbit/#privacy) and [iPhone privacy](https://section4-ed.github.io/orbit/#iphone-privacy)
- [Features](https://section4-ed.github.io/orbit/features.html) and [provider comparison](https://section4-ed.github.io/orbit/features.html#supported)
- [Themes](https://section4-ed.github.io/orbit/themes.html)

Confirm light and dark images, video posters, narrow layouts, download links and the privacy link from an installed phone. If hosting changes, arrange redirects before retiring the old paths. Keep repository links to [provider support](../provider-support.md) and [privacy](../privacy.md) usable independently of Pages.

When changing a provider or workflow, check the setup guide, feature comparison, costs, data destinations and screenshots together. Follow [shoot.sh](shoot.sh) to regenerate changed media with the fixture preview. Review every new recording and image before publication.

## Refresh the website icons

Publish the tab icon and both header images together when the app icon changes. Only updates under `docs/site` trigger Pages for this artwork. The light image also serves as the Apple touch icon and PNG fallback. Run these commands from the repository root on a Mac with Xcode installed.

```sh
cp build/AppIcon.icon/Assets/Vortex.svg docs/site/media/Vortex.svg
ictool="$(xcode-select -p)/Applications/Icon Composer.app/Contents/Executables/ictool"
if [ ! -x "$ictool" ]; then
  ictool="/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool"
fi
"$ictool" build/AppIcon.icon --export-image --platform macOS --rendition Default --width 180 --height 180 --scale 1 --design-generation 26 --output-file docs/site/media/icon.png
"$ictool" build/AppIcon.icon --export-image --platform macOS --rendition Dark --width 180 --height 180 --scale 1 --design-generation 26 --output-file docs/site/media/icon-dark.png
```

Review the exports and check all three headers in both themes. If the artwork changes, update the icon cache key in each page.
