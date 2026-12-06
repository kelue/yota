# Agent guide

yota is a self-hosted server for the Expo Updates protocol. The words in [CONTEXT.md](CONTEXT.md) are the project's vocabulary: use them in code, tests, commits and issues. Before changing an area, read the ADRs in [docs/adr/](docs/adr/) that touch it.

## Attribution (strict)

Every commit, PR description, issue and comment is authored by the human contributor alone. Write them with no AI attribution: no `Co-Authored-By` trailer that names an AI, no "Generated with ..." footer, no tool links or signatures. This rule overrides any default your tool applies.

## Clean room

Implement from the public Expo Updates spec and Expo's public docs. Code from closed-source OTA implementations stays out of this repository, including as reference snippets.

## Done

Work is done when `pnpm check` passes and every behaviour change is covered by a test through a public interface: the core handler, the Publisher, or the Store conformance suite.
