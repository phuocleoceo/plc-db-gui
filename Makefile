.PHONY: help bump release

VERSION_FILES := Cargo.toml Cargo.lock package.json package-lock.json src-tauri/tauri.conf.json

help: ## Show available commands
	@echo "Usage:"
	@echo "  make bump VERSION=1.2.3      Update version across Cargo/npm/Tauri files only"
	@echo "  make release VERSION=1.2.3   Bump version, commit, tag v1.2.3, and push to origin"

bump: ## Bump version across all project files (requires VERSION=x.y.z)
	@if [ -z "$(VERSION)" ]; then \
		echo "Error: VERSION is required. Example: make bump VERSION=1.2.3" >&2; \
		exit 1; \
	fi
	@./scripts/bump-version.sh "$(VERSION)"

release: ## Bump version, commit, create tag v<VERSION>, and push to origin
	@if [ -z "$(VERSION)" ]; then \
		echo "Error: VERSION is required. Example: make release VERSION=1.2.3" >&2; \
		exit 1; \
	fi
	@CLEAN_VERSION="$(patsubst v%,%,$(VERSION))"; \
	TAG="v$$CLEAN_VERSION"; \
	if git rev-parse "$$TAG" >/dev/null 2>&1; then \
		echo "Error: Tag $$TAG already exists locally." >&2; \
		exit 1; \
	fi; \
	./scripts/bump-version.sh "$$CLEAN_VERSION"; \
	for f in $(VERSION_FILES); do \
		if [ -f "$$f" ]; then git add "$$f"; fi; \
	done; \
	git commit -m "chore: bump version to $$CLEAN_VERSION"; \
	git tag "$$TAG"; \
	git push origin HEAD; \
	git push origin "$$TAG"; \
	echo "Released $$TAG successfully."
