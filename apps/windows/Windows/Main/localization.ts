const chinese: Record<string, string> = {
  "Input needed": "需要你的回应",
  "Login needed": "需要登录",
  "Payment needed": "需要付款",
  "Permission needed": "需要权限",
  "Verification needed": "需要验证",
};

export const localized = (text: string, locale: string) => locale.toLowerCase().startsWith("zh") ? chinese[text] ?? text : text;
