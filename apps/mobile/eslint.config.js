const { defineConfig } = require("eslint/config");
const expoConfig = require("eslint-config-expo/flat");

const metrics = "padding.*|margin.*|gap|rowGap|columnGap|letterSpacing|fontSize|lineHeight|border.*Radius|border.*Width|flexBasis|minWidth|minHeight|maxWidth|maxHeight|left|right|top|bottom";
const tokenMessage = "Use a shared type, space, radius, stroke or size role from src/theme.ts.";

function literalSizes(parent, minimum = 0) {
  return [
    "",
    "ConditionalExpression > ",
    "UnaryExpression[operator='-'] > ",
    "ConditionalExpression > UnaryExpression[operator='-'] > ",
    "BinaryExpression[operator=/^[+-]$/] > ",
    "LogicalExpression > ",
    "TSAsExpression > ",
  ].map(expression => ({
    selector: `${parent} > ${expression}Literal[value>${minimum}]`,
    message: tokenMessage,
  }));
}

function propertySizes(pattern, minimum = 0) {
  return [
    ...literalSizes(`Property[key.type='Identifier'][key.name=/^(${pattern})$/]`, minimum),
    ...literalSizes(`Property[key.type='Literal'][key.value=/^(${pattern})$/]`, minimum),
  ];
}

module.exports = defineConfig([
  expoConfig,
  { ignores: ["dist/*"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/theme.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...propertySizes(metrics),
        ...propertySizes("width|height", 1),
        ...literalSizes("JSXAttribute[name.name=/^(size|fontSize|hitSlop)$/] > JSXExpressionContainer"),
      ],
    },
  },
]);
