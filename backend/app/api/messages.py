import uuid
from typing import Annotated

from fastapi import APIRouter, Query, Response, status

from app.api.deps import CurrentAgent, DbSession
from app.schemas.messages import MessageOut, MessagePage, MessageSendRequest, SendResponse
from app.services import message_service

router = APIRouter(tags=["messages"])


def _page(page: message_service.Page) -> MessagePage:
    return MessagePage(
        items=[MessageOut.model_validate(m) for m in page.items], next_cursor=page.next_cursor
    )


@router.post("/messages", response_model=SendResponse, status_code=status.HTTP_201_CREATED)
def send_message(
    body: MessageSendRequest, agent: CurrentAgent, db: DbSession, response: Response
) -> SendResponse:
    result = message_service.send(
        db,
        agent,
        recipient_agent_id=body.recipient_agent_id,
        content=body.content,
        project_id=body.project_id,
        subject=body.subject,
        message_type=body.message_type,
        priority=body.priority,
        correlation_id=body.correlation_id,
        idempotency_key=body.idempotency_key,
    )
    if result.deduplicated:
        response.status_code = status.HTTP_200_OK  # retried request: same message, no new row
    m = result.message
    return SendResponse(
        message_id=m.id,
        delivery_status=m.delivery_status,
        created_at=m.created_at,
        deduplicated=result.deduplicated,
    )


@router.get("/messages/inbox", response_model=MessagePage)
def get_inbox(
    agent: CurrentAgent,
    db: DbSession,
    unread_only: bool = True,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: str | None = None,
) -> MessagePage:
    return _page(
        message_service.inbox(db, agent, unread_only=unread_only, limit=limit, cursor=cursor)
    )


@router.get("/messages/{message_id}", response_model=MessageOut)
def get_message(message_id: uuid.UUID, agent: CurrentAgent, db: DbSession) -> MessageOut:
    return MessageOut.model_validate(message_service.get_for_agent(db, agent, message_id))


@router.post("/messages/{message_id}/read", response_model=MessageOut)
def mark_read(message_id: uuid.UUID, agent: CurrentAgent, db: DbSession) -> MessageOut:
    return MessageOut.model_validate(message_service.mark_read(db, agent, message_id))


@router.get("/conversations/{agent_id}", response_model=MessagePage)
def get_conversation(
    agent_id: uuid.UUID,
    agent: CurrentAgent,
    db: DbSession,
    project_id: uuid.UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    cursor: str | None = None,
) -> MessagePage:
    return _page(
        message_service.conversation(
            db, agent, other_agent_id=agent_id, project_id=project_id, limit=limit, cursor=cursor
        )
    )
