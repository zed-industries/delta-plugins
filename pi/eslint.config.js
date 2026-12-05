// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

const noTopLevelMutableState = [
  {
    selector: ':matches(Program, Program > ExportNamedDeclaration) > VariableDeclaration[kind="let"]',
    message: "Do not use top-level mutable `let` bindings; keep state on an instance.",
  },
  {
    selector:
      ':matches(Program, Program > ExportNamedDeclaration) > VariableDeclaration > VariableDeclarator > NewExpression:matches([callee.name="Map"], [callee.name="Set"])',
    message: "Do not use top-level mutable Map/Set registries; keep state on an instance.",
  },
];

const coreRestrictedSyntax = [
  ...noTopLevelMutableState,
  {
    selector: "ImportExpression",
    message: "Use static imports so Claude Code's loader can load shared core.",
  },
  {
    selector: 'NewExpression[callee.name="Date"]',
    message: "Do not read wall-clock time in core/; pass timestamps via events or Platform.clock.",
  },
];

const syncCoreRestrictedSyntax = [
  ...coreRestrictedSyntax,
  {
    selector: ":matches(FunctionDeclaration, FunctionExpression, ArrowFunctionExpression)[async=true]",
    message: "State transitions in core/ must be synchronous (no async/await); keep async I/O in core/runtime/.",
  },
];

export default tseslint.config(
  { ignores: ["node_modules/"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: true, requireDefaultForNonUnion: false },
      ],
      "@typescript-eslint/use-unknown-in-catch-callback-variable": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true, allowBoolean: true }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true },
      ],
      "@typescript-eslint/require-await": "off",
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-restricted-syntax": ["error", ...noTopLevelMutableState],
    },
  },
  {
    files: ["core/**/*.ts"],
    rules: {
      "no-restricted-imports": "off",
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\.{1,2}/)",
              message: "Shared core may only import relative modules.",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        "process",
        "Buffer",
        "console",
        "fetch",
        "setTimeout",
        "setInterval",
        "setImmediate",
        "queueMicrotask",
        "performance",
        "crypto",
      ],
      "no-restricted-properties": [
        "error",
        { object: "Date", property: "now", message: "Pass timestamps via events or Platform.clock." },
        { object: "Math", property: "random", message: "Inject randomness/IDs via events or Platform." },
      ],
      "no-restricted-syntax": ["error", ...coreRestrictedSyntax],
    },
  },
  {
    files: ["core/**/*.ts"],
    ignores: ["core/runtime/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...syncCoreRestrictedSyntax],
    },
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
);
