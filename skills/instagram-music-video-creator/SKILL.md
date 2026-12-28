---
name: instagram-music-video-creator
description: Create general Instagram music content from the user's brand preferences and music/video preferences. Use for original music briefs, supplied tracks, lyric videos, audio-reactive Reels, music visualizers, soundtrack-led promos, teasers, cover art, and short music clips.
---

# Instagram Music Video Creator

Create a complete Instagram music-video package whose visuals, sound, typography, and caption fit the user's brand and chosen music direction.

## Intake

Ask only for missing details:

- brand name/handle, logo, colors, fonts, visual references, and forbidden imagery;
- audience, campaign goal, and CTA;
- treatment: original music, supplied track, lyric video, visualizer, teaser, promo, or cover-led Reel;
- genre, mood, tempo, instruments, vocal style, language, duration, and clean/explicit preference;
- audio/video file, lyrics, title, creator credit, and rights status;
- visual style, aspect ratio, resolution, subtitle/translation preference, and delivery format.

Use the user's brand preferences as the source of truth. Do not hard-code a particular handle, palette, font, language, or illustration style. If no brand direction is provided, use a clean high-contrast default and label it as an assumption.

## Audio workflow

For a supplied track, inspect duration, sample rate, channels, loudness, and peaks; select a meaningful high-impact clip; apply clean fades and normalization; then measure RMS, beats, or spectral landmarks when synchronization matters. Map build, drop, chorus, and peak moments to visual changes.

For original music, define genre, mood, tempo, instrumentation, structure, language, and vocal direction before generating. Describe musical qualities rather than imitating a living artist's identifiable style. If lyrics are not supplied, do not invent or reproduce copyrighted lyrics; use an instrumental visualizer or ask the user for text.

## Visual workflow

- Lyric video: map each user-provided lyric line to measured timestamps, keep translation concise, and use language-safe fonts.
- Audio-reactive visualizer: use bass, mid/vocal energy, and log-spaced spectrum as separate controls for zoom, glow, particles, rings, bars, and waveform.
- Teaser/promo: lead with the strongest musical moment, then show title/creator, brand treatment, and release CTA.
- Cover-led Reel: animate cover art with restrained motion and a clear final action.

Default Reel master: 1080x1920, 9:16, 30 fps, H.264, yuv420p, AAC, 48 kHz stereo, fast-start MP4. Keep titles, lyrics, handles, and CTAs away from the top and bottom interface areas. For RTL languages, apply RTL only to the appropriate text elements and verify glyph shaping and punctuation order.

## Deliverables and QA

Return the MP4, cover image, caption, CTA, credits, focused hashtags, audio note, and lyric/timestamp map when applicable. If rendering is unavailable, return a production-ready timeline, audio treatment, lyric map, visual prompts, brand settings, caption, and exact export settings.

Before delivery, verify media properties and loudness; inspect build/drop/peak, densest lyric, CTA, and cover frames; check timing, translation, special characters, text collisions, safe zones, thumbnail readability, clipping, clean fades, and credit/rights assumptions. Never claim a file was created if it was not.
