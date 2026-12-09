# Generic ANTLR4 LSP server

LSP server to provide diagnostics and completion for generic ANTLR grammars. Will give diagnostics and completion for parsers/lexers generated from `*.g4` files by [antlr4ng](https://github.com/mike-lischke/antlr4ng) and [antlr4-c3](https://github.com/mike-lischke/antlr4-c3).

## Parse limits

Parsing a very large or very deeply nested document can take long or overflow the stack, so the server doesn't parse documents past two limits. Such a document gets one information diagnostic, "Syntax errors and completions are not available for this document because it is too large" (or "too deeply nested"), and no completions.

- Length: 50,000 characters (`MAX_PARSED_DOCUMENT_LENGTH`).
- Nesting: 200 levels of `(`, `[` and `{` (`MAX_PARSED_NESTING_DEPTH`). Nesting is counted on the tokens of your lexer, so brackets in strings and comments don't count.

Both limits and the tokens that count as nesting can be changed with the last, optional argument of `ANTLR4LanguageServer` or the `ANTLR4LanguageService` constructor:

```ts
ANTLR4LanguageServer(['my-language'], createLexer, createParser, 'root', undefined, {
    maxDocumentLength: 100_000,
    maxNestingDepth: 500,
    openingTokens: ['(', '[', '{', MyLexer.BEGIN],
    closingTokens: [')', ']', '}', MyLexer.END],
})
```

- A token is given by its text or by its type in your lexer. A text is compared with the text of a token as the document has it. Give the type of a token that can be written in more than one way, such as a keyword in a language that ignores case, or that has no text of its own, such as an indent.
- `openingTokens` and `closingTokens` must be given together.
- `Infinity` turns a limit off. A limit that can't be meant, such as a negative number, makes the constructor throw.
- With higher limits, the server spends longer on a document that is slow to read or parse.

When the check of a document for syntax errors fails, for example because the parser overflows the stack on a document within the limits, the document gets the information diagnostic "Syntax errors are not available for this document because checking it failed" in place of its syntax errors.

A subclass of `ANTLR4LanguageService` that overrides `doValidation` or `doComplete` replaces these checks. It can call `this.parseLimitReason(text)`, which returns why a text is not parsed, or `undefined` when it is, to keep them.
