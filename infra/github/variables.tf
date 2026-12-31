# GitHub App ID(숫자). default에 숫자 리터럴로 둔다. 값은 gh api /apps/<slug> --jq .id(owner ukyi-app)로 읽는다.
# data.github_app은 fine-grained 토큰에서 404로 죽어 plan을 조용히 무변경으로 만든다(설계 B.1 P04).
# private App의 ID는 익명 조회가 안 되는 값이라 이 공개 파일에 처음 실린다. 자격은 아니다(키가 있어야 토큰을 발급한다).
# -var·tfvars로 넘기지 않는다(래퍼가 tfvars를 거부한다). 0이면 plan이 여기서 멈춘다.
# 이름 homelab-deploy·homelab-merge는 남의 App이다. bypass에 남의 App이 들지 않게 ukyi-deploy·ukyi-merge 설정 화면의 App ID를 적는다(설계 B.8 E5).
variable "homelab_deploy_app_id" {
  description = "App ukyi-deploy의 ID(ruleset C bypass)"
  type        = number
  default     = 5404211

  validation {
    condition     = var.homelab_deploy_app_id > 0
    error_message = "homelab_deploy_app_id가 0이다. App ukyi-deploy를 만든 뒤 variables.tf의 default에 숫자로 적는다."
  }
}

variable "homelab_merge_app_id" {
  description = "App ukyi-merge의 ID(ruleset B bypass)"
  type        = number
  default     = 5404220

  validation {
    condition     = var.homelab_merge_app_id > 0
    error_message = "homelab_merge_app_id가 0이다. App ukyi-merge를 만든 뒤 variables.tf의 default에 숫자로 적는다."
  }
}

variable "homelab_writer_app_id" {
  description = "App ukyi-writer의 ID(ruleset E bypass)"
  type        = number
  default     = 5621177

  validation {
    condition     = var.homelab_writer_app_id > 0
    error_message = "homelab_writer_app_id가 0이다. App ukyi-writer를 만든 뒤 variables.tf의 default에 숫자로 적는다."
  }
}

variable "renovate_app_id" {
  description = "호스팅형 Renovate App(Mend)의 ID(ruleset F bypass)"
  type        = number
  default     = 2740

  validation {
    condition     = var.renovate_app_id > 0
    error_message = "renovate_app_id가 0이다. Renovate App의 ID를 variables.tf의 default에 숫자로 적는다."
  }
}

# private_writer_repos(locals.tf) 가운데 ukyi-writer를 설치한 저장소. 이름을 더하면 그 저장소에 bot-branches가 생기고 writer-fence가
# bot/을 비운다. 설치가 먼저다: bot-branches의 통과 신원이 설치되지 않은 App이면 GitHub이 ruleset 만들기를 422로 거절하는 것으로 보인다.
# locals가 아니라 변수인 이유: 시험이 열기 전과 연 뒤의 모습을 모두 그린다. 값은 여기 default에만 적는다(래퍼가 TF_VAR_*와 tfvars를 막는다).
variable "private_writer_installed" {
  description = "ukyi-writer를 설치해 bot/을 연 private 저장소"
  type        = set(string)
  default     = []
  nullable    = false

  # 공개 저장소의 이름을 받으면 지식 저장소는 닫힌 채 그 저장소의 bot/이 쓰기 App에 열린다.
  validation {
    condition     = length(setsubtract(var.private_writer_installed, local.private_writer_repos)) == 0
    error_message = "private_writer_installed에 private_writer_repos(locals.tf) 밖의 이름이 있다. 오타이거나 이 목록으로 열 수 없는 저장소다."
  }
}
