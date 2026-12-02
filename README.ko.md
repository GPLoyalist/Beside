# Beside

Beside는 macOS Apple Silicon용 Firefox 기반 AI 브라우저 개발 미리보기입니다. 대화 패널, 같은 대화에서 이어지는 웹 작업, 명시한 탭·파일 첨부와 로컬 CLI를 제공합니다. API 제공자, ChatGPT 구독 연결, 사용자가 등록한 OpenAI 호환 서버를 지원합니다.

- [소스 빌드](docs/BUILDING.md): Python 3.12.x, Docker Desktop, Xcode 명령줄 도구가 필요합니다. 입력 다운로드·검증과 네트워크 없는 컴파일을 구분합니다.
- [사용 및 모델 설정](docs/USAGE.md), [CLI 계약과 예제](docs/CLI.md)
- [알려진 제한](docs/KNOWN_ISSUES.md), [구조](docs/ARCHITECTURE.md), [기여](CONTRIBUTING.md), [보안 제보](SECURITY.md)

검증 플랫폼은 macOS arm64입니다. Firefox의 빌드 대상 11.0은 전체 앱의 최소 지원 OS 보장이 아닙니다. 깨끗한 환경의 빌드 성공이나 배포 서명·공증을 이 문서만으로 보장하지 않습니다. 설치는 별도 선택입니다.

기본 진입점은 `python3.12 build/beside.py status`와 `python3.12 build/beside.py run product`입니다. 실행 전 빌드 문서를 읽어 주세요. 완성된 앱에는 Node가 포함됩니다.

자체 코드는 [GPL-3.0-or-later](LICENSE)로 제공하며 Firefox와 의존성의 원래 라이선스·고지는 별도로 적용됩니다. [라이선스 적용 범위](docs/LICENSING.md)와 [제3자 고지](THIRD_PARTY_NOTICES.md)에 런타임 재배포 전에 확인할 패키지 고지 2건을 명시했습니다.
