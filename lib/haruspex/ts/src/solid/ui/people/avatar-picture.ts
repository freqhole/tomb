import { validateAvatar } from "../../../social/profile/values.js";

export function avatarPicture(person: { picture?: string | null; avatar?: string | null }): string | undefined {
  const value = person.picture === undefined ? person.avatar : person.picture;
  return value && /^data:image\//iu.test(value) && validateAvatar(value).ok ? value : undefined;
}
