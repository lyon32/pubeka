import { useState } from 'react';

interface AnsweringQuery {
  isLoading: boolean;
  failureCount: number;
}

/**
 * Vrai dès que chaque lecture a donné sa première réponse, ou une première panne. À utiliser quand un bloc chargé du serveur se
 * place AU-DESSUS de boutons : affiché après coup, il les décale et le geste en cours est perdu. Une fois vrai, le reste :
 * une nouvelle lecture en arrière-plan ne fait jamais disparaître l'écran.
 */
export function useFirstAnswer(queries: readonly AnsweringQuery[]): boolean {
  const waiting = queries.some((query) => query.isLoading && query.failureCount === 0);
  const [answered, setAnswered] = useState(false);
  if (!waiting && !answered) setAnswered(true);
  return answered || !waiting;
}
