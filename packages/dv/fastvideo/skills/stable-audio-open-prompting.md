# Stable Audio Open prompts for task t2a

Model `stable-audio-open-1.0` for task `t2a` makes one clip of sound from an English description of the sound. It makes sound effects, ambience, field recordings and instrumental music. It cannot speak or sing, so write words that someone says in a clip of a speech model. Read the longest clip and the `extra` parameters with `dv_models_get`.

## Prompt

Write the prompt in English as a short list of facts about the sound, separated by commas. Other languages give worse clips.

- **Sound effect.** Name the source, the action and the surface or place: `a heavy wooden door creaks open slowly, then slams shut, large stone hall, reverb`. Describe one event or one short sequence per clip.
- **Ambience.** Name the place, the time and the sounds in it: `night forest ambience, crickets, distant owl, light wind in the leaves, no music`.
- **Music.** Name the genre, the instruments, the mood and the tempo in BPM: `slow western film score, fingerpicked acoustic guitar, soft harmonica, warm string pad, 80 BPM, calm, no vocals`. The model is weaker at music than at sound effects, and weaker in some styles than in others, so ask the user to judge a cue before it goes under many shots.

Write `no vocals` or `no music` when a clip must not have them, or put the unwanted sounds in `extra.negative_prompt`.

## Length

Set `extra.duration_sec` to the length that the clip must fill: the length of the shot for a sound effect on one shot, or the total length of the shots for a cue that runs under several. Split a longer sound into several clips.

## Takes

The model takes a seed: the same prompt, seed and `extra` give the same clip. To vary a take that the user liked, call again with the seed from its report and change the prompt or `extra`. The new take often stays close to the old one, but any change can alter the whole clip, so do not promise the user that the rest stays the same. To get a different take, leave out the seed.

You cannot hear a take, so describe it by what you asked for, not by how it sounds.

## Sources

- [Stable Audio Open 1.0 model card](https://huggingface.co/stabilityai/stable-audio-open-1.0), the sections "Model Description" and "Limitations and biases"
