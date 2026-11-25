"""Errors safe to display in the node and HTTP responses."""


class AgentError(ValueError):
    """An operation failed without committing a new working prompt."""


class SessionConflict(AgentError):
    """A stale or concurrent edit needs the current revision before retrying."""


class ModelRefusal(AgentError):
    """An explicit refusal is terminal, not a response-format repair task."""


def is_displayable_agent_error(error):
    """Recognize our safe errors retained by old node instances after package reload.

    A name alone is insufficient: require the exact owning module and ValueError
    ancestry. Unrelated exceptions still receive the generic internal-error UI.
    """
    return isinstance(error, ValueError) and any(
        cls.__module__ == __name__ and cls.__name__ == "AgentError"
        for cls in type(error).__mro__)
