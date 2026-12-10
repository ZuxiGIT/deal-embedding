import {
  Action, Binary, CheckedProgram, EventContract, Expr, Has, PackModule, PathExpr,
  RenderCall, RenderForEach, RenderNode, RenderScope, RenderWhen, TypeRef, Unary
} from './deal-compiler/dealui/model';

// Port of tools/PayloadConsumption.java. Walk the checked graph, not source text.
export function unconsumedPayload(program: CheckedProgram, pack: PackModule): string | null {
  return walk(program.rootNodes, pack);
}

function walk(nodes: RenderNode[], pack: PackModule): string | null {
  for (const node of nodes) {
    let detail: string | null = null;
    if (node instanceof RenderCall) {
      detail = checkCall(node, pack);
      if (detail === null) detail = walk(node.children, pack);
    } else if (node instanceof RenderWhen) {
      detail = walk(node.thenNodes, pack);
      if (detail === null) detail = walk(node.elseNodes, pack);
    } else if (node instanceof RenderForEach) {
      detail = walk(node.children, pack);
    } else if (node instanceof RenderScope) {
      detail = walk(node.children, pack);
    }
    if (detail !== null) return detail;
  }
  return null;
}

function checkCall(call: RenderCall, pack: PackModule): string | null {
  const name = call.name.substring(call.name.lastIndexOf('.') + 1);
  const component = pack.components.get(name);
  if (component === undefined) return null;
  const events = new Map<string, TypeRef>();
  for (const contract of component.contracts) {
    if (contract instanceof EventContract) {
      const payload = contract.payload;
      if (payload !== null) events.set(contract.prop, payload);
    }
  }
  for (const prop of call.arguments_.keys()) {
    const argument = call.arguments_.get(prop);
    const payload = events.get(prop);
    if (payload !== undefined && argument instanceof Action && !containsPayload(argument)) {
      // The current checked UI TypeRef collapses array ranks and does not
      // retain canonical nullability (e.g. unknown | null). Only unambiguous
      // primitive scalar types get a type spelling; leave other guidance neutral.
      const scalar = !payload.array() && !payload.optional
        && (payload.name === 'number' || payload.name === 'string' || payload.name === 'boolean');
      const supplied = scalar ? payload.name : 'a payload of the declared event type';
      return 'PAYLOAD_UNCONSUMED ' + component.name + '.' + prop
        + ': at least one action field must consume the declared payload. This event supplies '
        + supplied + '; bind it to a compatible declared field of ' + argument.name
        + ' using ' + prop + ': action ' + argument.name
        + ' {field: payload}. Replace field with the intended action field; retain other required fields.'
        + ' The event payload is not a row identifier: bind row identity separately when needed, or choose a control whose declared payload matches the intended action.';
    }
  }
  return null;
}

function containsPayload(expression: Expr): boolean {
  if (expression instanceof PathExpr) {
    return expression.parts.length !== 0 && expression.parts[0] === 'payload';
  }
  if (expression instanceof Binary) {
    return containsPayload(expression.left) || containsPayload(expression.right);
  }
  if (expression instanceof Unary) return containsPayload(expression.operand);
  if (expression instanceof Has) return containsPayload(expression.path);
  if (expression instanceof Action) {
    for (const value of expression.fields.values()) {
      if (containsPayload(value)) return true;
    }
  }
  return false;
}
