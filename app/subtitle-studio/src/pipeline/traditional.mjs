// Port of youtube/zh_subs/to_traditional.py `convert` (and fix_locative_li).
//
// OpenCC's s2tw / s2hk / s2t, from the pure-JS dictionaries of opencc-js, so it runs in
// workerd with no WASM and no I/O. The configs below are copied from opencc-js's own
// `s2tw` / `s2hk` / `s2t` entries (preset/cn2t.js): Taiwan character forms, wording
// untouched. NOT s2twp, which rewrites vocabulary (軟件 -> 軟體); it is left out on
// purpose, so variant "twp" throws.
import { ConverterBuilder } from "opencc-js/core";
import CJK_Compatibility_Ideographs from "opencc-js/dict/CJK_Compatibility_Ideographs";
import STCharacters from "opencc-js/dict/STCharacters";
import STPhrases from "opencc-js/dict/STPhrases";
import STPhrases_Regional from "opencc-js/dict/STPhrases_GeneratedFromRegionalPhrases";
import TWVariants from "opencc-js/dict/TWVariants";
import TWVariantsPhrases from "opencc-js/dict/TWVariantsPhrases";
import HKVariants from "opencc-js/dict/HKVariants";
import HKVariantsPhrases from "opencc-js/dict/HKVariantsPhrases";

const normalizationChain = [[CJK_Compatibility_Ideographs]];
const st = [STPhrases, STPhrases_Regional, STCharacters];
const preset = {
	from: { cn: true },
	to: { tw: true, hk: true },
	configs: {
		s2tw: { normalizationChain, segmentation: [STPhrases, STPhrases_Regional],
			conversionChain: [st, [TWVariantsPhrases, TWVariants]] },
		s2hk: { normalizationChain, segmentation: [STPhrases, STPhrases_Regional],
			conversionChain: [st, [HKVariantsPhrases, HKVariants]] },
		s2t: { normalizationChain, conversionChain: [st] },
	},
};
const Converter = ConverterBuilder(preset);

// Python's CONFIGS, minus twp.
export const CONFIGS = { tw: "s2tw", hk: "s2hk", t: "s2t" };
const OPTIONS = { tw: { from: "cn", to: "tw" }, hk: { from: "cn", to: "hk" }, t: { from: "cn", to: "t" } };

// Nouns after which OpenCC leaves 里 (locative "inside") unconverted; see the Python.
export const LOCATIVE_BEFORE_LI = ["教會", "指南", "心", "家", "手冊", "房間", "城市",
	"世界", "生活", "生命", "聖經", "書", "課程", "群體"];

export function fix_locative_li(text, inside = "裡") {
	for (const noun of LOCATIVE_BEFORE_LI) text = text.split(noun + "里").join(noun + inside);
	return text;
}

const converters = {};
export function convert(text, variant = "tw") {
	if (!OPTIONS[variant]) throw new Error(`unknown variant ${variant} (tw, hk or t)`);
	const conv = (converters[variant] ||= Converter(OPTIONS[variant]));
	return fix_locative_li(conv(text), variant === "hk" ? "裏" : "裡");
}
