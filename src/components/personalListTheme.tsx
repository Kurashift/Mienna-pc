import {
  Ban,
  Bookmark,
  Clock,
  Flag,
  Folder,
  Star,
  Tag,
  User,
  type LucideIcon,
} from "lucide-react";
import type {
  PersonalListColorKey,
  PersonalListIconKey,
} from "../api/client";

export const PERSONAL_LIST_COLORS: Array<{
  key: PersonalListColorKey;
  label: string;
  textClass: string;
  dotClass: string;
  softBgClass: string;
  ringClass: string;
}> = [
  {
    key: "amber",
    label: "琥珀",
    textClass: "text-pl-amber",
    dotClass: "bg-pl-amber",
    softBgClass: "bg-pl-amber-soft",
    ringClass: "ring-pl-amber",
  },
  {
    key: "coral",
    label: "珊瑚",
    textClass: "text-pl-coral",
    dotClass: "bg-pl-coral",
    softBgClass: "bg-pl-coral-soft",
    ringClass: "ring-pl-coral",
  },
  {
    key: "teal",
    label: "青碧",
    textClass: "text-pl-teal",
    dotClass: "bg-pl-teal",
    softBgClass: "bg-pl-teal-soft",
    ringClass: "ring-pl-teal",
  },
  {
    key: "blue",
    label: "湛蓝",
    textClass: "text-pl-blue",
    dotClass: "bg-pl-blue",
    softBgClass: "bg-pl-blue-soft",
    ringClass: "ring-pl-blue",
  },
  {
    key: "purple",
    label: "紫罗兰",
    textClass: "text-pl-purple",
    dotClass: "bg-pl-purple",
    softBgClass: "bg-pl-purple-soft",
    ringClass: "ring-pl-purple",
  },
  {
    key: "green",
    label: "翠绿",
    textClass: "text-pl-green",
    dotClass: "bg-pl-green",
    softBgClass: "bg-pl-green-soft",
    ringClass: "ring-pl-green",
  },
  {
    key: "rose",
    label: "玫红",
    textClass: "text-pl-rose",
    dotClass: "bg-pl-rose",
    softBgClass: "bg-pl-rose-soft",
    ringClass: "ring-pl-rose",
  },
  {
    key: "slate",
    label: "岩灰",
    textClass: "text-pl-slate",
    dotClass: "bg-pl-slate",
    softBgClass: "bg-pl-slate-soft",
    ringClass: "ring-pl-slate",
  },
];

export const PERSONAL_LIST_ICONS: Array<{
  key: PersonalListIconKey;
  label: string;
  Icon: LucideIcon;
}> = [
  { key: "flag", label: "旗标", Icon: Flag },
  { key: "block", label: "搁置", Icon: Ban },
  { key: "person", label: "作者", Icon: User },
  { key: "bookmark", label: "书签", Icon: Bookmark },
  { key: "star", label: "星标", Icon: Star },
  { key: "folder", label: "归档", Icon: Folder },
  { key: "schedule", label: "稍后", Icon: Clock },
  { key: "label", label: "标签", Icon: Tag },
];

export function getPersonalListColor(key: string) {
  return (
    PERSONAL_LIST_COLORS.find((c) => c.key === key) ?? PERSONAL_LIST_COLORS[0]
  );
}

export function getPersonalListIcon(key: string): LucideIcon {
  return (
    PERSONAL_LIST_ICONS.find((i) => i.key === key)?.Icon ??
    PERSONAL_LIST_ICONS[0].Icon
  );
}
