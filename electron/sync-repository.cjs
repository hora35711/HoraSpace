// 直接连接 GitHub 或 Gitee。令牌通过认证头传递，地址、错误和日志均不包含凭据。
class SyncRepository {
  constructor(repository, token, request = globalThis.fetch) {
    // 统一处理粘贴的无效地址，提供与移动端一致的提示。
    let url
    try { url = new URL(repository) }
    catch { throw new Error("请输入 GitHub 或 Gitee 私有仓库的 HTTPS 地址") }
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/.exec(url.pathname)
    this.isGitee = url.origin === "https://gitee.com"
    if ((!this.isGitee && url.origin !== "https://github.com") || url.username || url.password || url.search || url.hash || !match) {
      throw new Error("请输入 GitHub 或 Gitee 私有仓库的 HTTPS 地址")
    }
    const name = match[2].replace(/\.git$/, "")
    if (!name || [".", ".."].includes(name) || [".", ".."].includes(match[1]) || !token) throw new Error("需要填写仓库地址和访问令牌")
    const api = this.isGitee ? "https://gitee.com/api/v5" : "https://api.github.com"
    this.base = `${api}/repos/${encodeURIComponent(match[1])}/${encodeURIComponent(name)}`
    this.token = token
    this.request = request
  }

  async call(path, method = "GET", body) {
    const response = await this.request(this.base + path, {
      method,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
      headers: {
        "Authorization": `Bearer ${this.token}`,
        "Accept": this.isGitee ? "application/json" : "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return response
  }

  async privateBranch() {
    const response = await this.call("")
    if (!response.ok) throw new Error(`仓库访问失败（${response.status}）`)
    const repository = await response.json()
    if (repository?.private !== true) throw new Error("请选择私有仓库")
    // 平台可能在仓库首次提交前省略默认分支。
    if (typeof repository.default_branch !== "string" || !repository.default_branch.trim()) {
      throw new Error("仓库还没有可用的默认分支，请在仓库网页提交一个 README.md 后重试")
    }
    return repository.default_branch
  }

  contentPath(name) {
    // 同步只访问固定目录和程序生成的文件名。
    if (!/^(index|[0-9a-f]{64})\.bin$/.test(name)) throw new Error("同步文件名无效")
    return "/contents/.hora-sync/" + name
  }

  async read(name, branch) {
    const response = await this.call(this.contentPath(name) + "?ref=" + encodeURIComponent(branch))
    if (response.status === 404) return this.readFromListing(name, branch)
    if (response.status === 409) throw new Error("请先用 README 初始化私有仓库")
    if (!response.ok) throw new Error(`拉取失败（${response.status}）`)
    const payload = await response.json()
    // Gitee 可用 200 + 空列表表示目标路径还不存在。
    if (this.isGitee && Array.isArray(payload) && payload.length === 0) return this.readFromListing(name, branch)
    const item = this.isGitee && Array.isArray(payload) && payload.length === 1 &&
      payload[0]?.type === "file" && payload[0]?.name === name ? payload[0] : payload
    if (typeof item?.sha !== "string" || !item.sha) throw new Error("仓库同步内容格式无效")
    return { data: this.decodeContent(item), revision: item.sha }
  }

  // 文件接口漏报时，用相同分支的目录项定位原始 Git Blob。
  async readFromListing(name, branch) {
    if (!this.isGitee || name === "index.bin") return null
    const response = await this.call("/contents/.hora-sync?ref=" + encodeURIComponent(branch))
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`读取同步目录失败（${response.status}）`)
    const listing = await response.json()
    if (!Array.isArray(listing)) throw new Error("仓库同步目录格式无效")
    const file = listing.find((entry) => entry?.name === name && entry?.type === "file")
    if (!file) return null
    const data = await this.readOriginalObject(file.sha)
    return data ? { data, revision: file.sha } : null
  }

  // 只访问当前可信仓库的 Blob API，不跟随响应提供的 URL。
  async readOriginalObject(revision) {
    if (!this.isGitee || typeof revision !== "string" || !/^[a-f0-9]{40}$/i.test(revision)) return null
    const response = await this.call("/git/blobs/" + revision)
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`读取原始同步文件失败（${response.status}）`)
    return this.decodeContent(await response.json())
  }

  decodeContent(item) {
    if (item?.encoding !== "base64" || typeof item.content !== "string") throw new Error("仓库同步内容格式无效")
    const clearEncoding = item.content.replace(/\s/g, "")
    if (clearEncoding.length > 1_000_000) throw new Error("同步文件超过大小限制")
    const data = Buffer.from(clearEncoding, "base64")
    if (data.toString("base64") !== clearEncoding) throw new Error("仓库同步内容编码无效")
    return data
  }

  /** 用读取时的 blob SHA 更新索引，远端变化时由调用方重新读取并合并。 */
  async write(name, branch, data, revision) {
    if (!Buffer.isBuffer(data) || data.length < 28 || data.length > 750_000) throw new Error("同步密文大小无效")
    // Gitee 新建使用 POST，更新同样要求此前读到的文件 SHA。
    const method = this.isGitee && !revision ? "POST" : "PUT"
    const response = await this.call(this.contentPath(name), method, {
      branch,
      message: "Update encrypted Hora workspace",
      content: data.toString("base64"),
      ...(revision ? { sha: revision } : {}),
    })
    if (response.status === 409) return "conflict"
    if ((response.status === 422 && !revision) || (this.isGitee && [400, 422].includes(response.status))) {
      const latest = await this.read(name, branch)
      if (latest?.revision !== revision) return "conflict"
    }
    if (!response.ok) throw new Error(`上传失败（${response.status}）`)
    return "written"
  }
}

module.exports = { SyncRepository }
