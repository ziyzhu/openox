import { BookMarked } from "lucide-react";
import type { ConversationRepository } from "../../../Windows/Shared/contracts";
import { RemovableChip } from "../../UI/Chip";
import { t } from "../../../Windows/Renderer/L10n";

export function repositoryLabels(repositories: ConversationRepository[]) {
  const counts = Map.groupBy(repositories, repository => repository.name);
  return new Map(repositories.map(repository => {
    const parent = (counts.get(repository.name)?.length ?? 0) > 1 ? repository.root.split(/[\\/]/).filter(Boolean).at(-2) : undefined;
    return [repository.root, parent ? parent + "/" + repository.name : repository.name] as const;
  }));
}

export function GitRepositoryChips({ repositories, open }: { repositories: ConversationRepository[]; open: (root: string) => void }) {
  const labels = repositoryLabels(repositories);
  return <>{repositories.map(repository => <RemovableChip key={repository.root} icon={<BookMarked size={14} />} text={labels.get(repository.root)!}
    aria-label={t("Git repository %@", labels.get(repository.root)!)} data-testid={"conversation.gitRepository." + repository.root} onClick={() => open(repository.root)} />)}</>;
}
