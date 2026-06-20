# AGENTS.md instructions

<INSTRUCTIONS>
@/Users/hunchulchoi/.codex/RTK.md
@/Users/hunchulchoi/.codex/CAVEMAN.md

- 체크포인트마다 변경사항을 git commit으로 남긴다.
- VS Code 전용 API는 extension/adapter 계층에 가둔다. domain/core/services/store는 JetBrains 플러그인에서도 재사용할 수 있게 IDE 중립 인터페이스로 설계한다.
- 새 기능은 먼저 IDE 중립 port/interface를 고려하고, VS Code 구현은 얇은 wrapper로 붙인다.
- DB 메타데이터 모델은 table 전용 이름으로 확장하지 말고 schema object 기준으로 추상화한다. type별 구조 차이는 domain 타입/스토어 API에서 드러나게 한다.
- 당분간 DB 기능 확장은 Oracle을 우선한다. PostgreSQL은 기존 동작 유지 수준으로 다루고, 새 Oracle 기능 때문에 core 추상화가 깨지지 않게 한다.
</INSTRUCTIONS>
