/**
 * Turn one successful catalogued action's stdout into the output the command documents.
 *
 * Actions without a transform pass stdout through unchanged. The fixed queries and mapping and the
 * caller's selector values are checked by the action catalog, never by a caller-supplied query.
 */
import { getGhAction, type ActionValues } from './actions.ts'
import { shapePrInspectOutput } from './pr-inspect.ts'
import { shapePrStatusOutput, shapePrThreadsOutput } from './pr-review.ts'

/**
 * Shape one successful action's stdout.
 *
 * @param name - The action name, e.g. `pr:inspect`.
 * @param values - The validated action values, which choose the output variant.
 * @param stdout - What gh printed on stdout.
 * @param allowRelatedRepository - Policy predicate for repositories referenced by the result.
 * @returns The documented output, or stdout unchanged for an action without a transform.
 * @throws {Error} When the upstream answer does not have the shape the action documents.
 */
export function shapeGhActionOutput(
  name: string,
  values: ActionValues,
  stdout: string,
  allowRelatedRepository?: (repository: string) => boolean,
): string {
  const action = getGhAction(name)
  switch (action.transform) {
    case undefined:
      return stdout
    case 'pr-inspect':
      return shapePrInspectOutput(stdout, values['brief'] === true, allowRelatedRepository)
    case 'pr-threads':
      return shapePrThreadsOutput(stdout)
    case 'pr-status':
      return shapePrStatusOutput(stdout)
  }
}
