import { App, Plugin, PluginSettingTab, Setting, TFile, TFolder, Notice, Modal, WorkspaceLeaf } from 'obsidian';

interface AnnotationSplitterSettings {
	outputFolder: string;
	fileNamePattern: string;
	includeChapter: boolean;
	createBacklinks: boolean;
	addReviewTag: boolean;
	annotationType: 'auto' | 'weread' | 'research';
	createBookFolders: boolean;
}

const DEFAULT_SETTINGS: AnnotationSplitterSettings = {
	outputFolder: '',
	fileNamePattern: '{书名}-{章节}-{序号}',
	includeChapter: true,
	createBacklinks: true,
	addReviewTag: true,
	annotationType: 'auto',
	createBookFolders: false
};

interface ProcessedRecord {
	[sourceFile: string]: string[]; // 源文件路径 -> 已处理的批注ID列表
}

interface AnnotationData {
	content: string;
	chapter: string;
	createdDate: string;
	annotationId: string;
	lineNumber: number;
	type: 'weread' | 'research';
}

interface ResearchAnnotationData extends AnnotationData {
	pdfLink: string;
	pageNumber: string;
	selectionInfo: string;
	imageRefs?: string[];
}

interface BookInfo {
	title: string;
	author: string;
	source: string;
}

interface ResearchPaperInfo {
	title: string;
	authors: string;
	year: string;
	source: string;
}

export default class AnnotationSplitterPlugin extends Plugin {
	settings: AnnotationSplitterSettings;
	processedRecord: ProcessedRecord = {};

	async onload() {
		await this.loadSettings();
		await this.loadProcessedRecord();

		// 添加侧边栏图标
		this.addRibbonIcon('file-text', '拆分批注', (evt: MouseEvent) => {
			this.splitCurrentFile();
		});

		// 添加命令到命令面板
		this.addCommand({
			id: 'split-current-file',
			name: '拆分当前文件的批注',
			callback: () => this.splitCurrentFile()
		});

		this.addCommand({
			id: 'split-folder',
			name: '批量拆分文件夹中的批注',
			callback: () => this.showFolderSelectionModal()
		});

		this.addCommand({
			id: 'clear-records',
			name: '清理处理记录（重新拆分）',
			callback: () => this.clearProcessedRecords()
		});

		// 添加设置页面
		this.addSettingTab(new AnnotationSplitterSettingTab(this.app, this));
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	async loadProcessedRecord() {
		const data = await this.loadData();
		this.processedRecord = data?.processedRecord || {};
	}

	async saveProcessedRecord() {
		const data = await this.loadData() || {};
		data.processedRecord = this.processedRecord;
		await this.saveData(data);
	}

	async splitCurrentFile() {
		const activeFile = this.app.workspace.getActiveFile();
		if (!activeFile) {
			new Notice('请先打开一个文件');
			return;
		}

		await this.processFile(activeFile);
	}

	showFolderSelectionModal() {
		new FolderSelectionModal(this.app, (folderPath: string) => {
			this.processFolderFiles(folderPath);
		}).open();
	}

	async processFolderFiles(folderPath: string) {
		const folder = this.app.vault.getAbstractFileByPath(folderPath);
		if (!folder || !(folder instanceof TFolder)) {
			new Notice('指定的文件夹不存在');
			return;
		}

		let processedCount = 0;
		const files = folder.children.filter(file => file instanceof TFile && file.extension === 'md') as TFile[];

		for (const file of files) {
			const newAnnotations = await this.processFile(file);
			if (newAnnotations > 0) {
				processedCount += newAnnotations;
			}
		}

		new Notice(`批量处理完成，共拆分 ${processedCount} 条新批注`);
	}

	async processFile(file: TFile): Promise<number> {
		try {
			const content = await this.app.vault.read(file);
			
			// 检测批注类型
			const annotationType = this.detectAnnotationType(content);
			
			let bookInfo: BookInfo | ResearchPaperInfo;
			let annotations: AnnotationData[];
			let needsUpdate = false;
			let updatedContent = content;
			
			if (annotationType === 'research') {
				bookInfo = this.extractResearchPaperInfo(content);
				const result = await this.extractResearchAnnotations(content, file);
				annotations = result.annotations;
				needsUpdate = result.needsUpdate;
				updatedContent = result.updatedContent;
			} else {
				bookInfo = this.extractBookInfo(content);
				annotations = this.extractAnnotations(content);
			}
			
			const filePath = file.path;
			const processedIds = this.processedRecord[filePath] || [];
			const newAnnotations = annotations.filter(ann => !processedIds.includes(ann.annotationId));

			if (newAnnotations.length === 0) {
				new Notice(`${file.name}: 没有新的批注需要拆分`);
				return 0;
			}

			let successCount = 0;
			for (let i = 0; i < newAnnotations.length; i++) {
				const annotation = newAnnotations[i];
				const fileName = this.generateFileName(bookInfo, annotation, i + 1);
				const noteContent = this.generateNoteContent(bookInfo, annotation, file);
				
				await this.createAnnotationFile(fileName, noteContent, bookInfo);
				
				// 更新处理记录
				if (!this.processedRecord[filePath]) {
					this.processedRecord[filePath] = [];
				}
				this.processedRecord[filePath].push(annotation.annotationId);
				successCount++;
			}

			// 如果是科研批注且需要更新原文件（添加了时间戳和ID）
			if (needsUpdate) {
				await this.app.vault.modify(file, updatedContent);
				new Notice(`${file.name}: 已为批注添加时间戳和ID`);
			}

			await this.saveProcessedRecord();
			new Notice(`${file.name}: 成功拆分 ${successCount} 条新批注`);
			return successCount;
		} catch (error) {
			console.error('处理文件时出错:', error);
			new Notice(`处理 ${file.name} 时出错: ${error.message}`);
			return 0;
		}
	}

	extractBookInfo(content: string): BookInfo {
		// 多种方式尝试提取书名
		let title = '未知书名';
		const titlePatterns = [
			/>\s*\*\*《(.+?)》\*\*/,  // > **《书名》**
			/^##\s*(.+?)$/m,         // ## 书名
			/《(.+?)》/              // 任何位置的《书名》
		];

		for (const pattern of titlePatterns) {
			const match = content.match(pattern);
			if (match) {
				title = match[1];
				break;
			}
		}

		const authorMatch = content.match(/作者\s*\|\s*(.+?)\s*\|/);
		const sourceMatch = content.match(/来源\s*\|\s*\[(.+?)\]/);

		return {
			title: title,
			author: authorMatch ? authorMatch[1] : '未知作者',
			source: sourceMatch ? sourceMatch[1] : '未知来源'
		};
	}

	detectAnnotationType(content: string): 'weread' | 'research' {
		if (this.settings.annotationType !== 'auto') {
			return this.settings.annotationType as 'weread' | 'research';
		}
		
		// 自动检测：如果包含PDF批注标记，则认为是科研类型
		if (content.includes('> [!PDF|]') || content.includes('[[') && content.includes('.pdf#page=')) {
			return 'research';
		}
		
		// 否则默认为微信读书类型
		return 'weread';
	}

	extractResearchPaperInfo(content: string): ResearchPaperInfo {
		// 从PDF链接中提取文献信息
		const pdfMatch = content.match(/\[\[(.+?)\.pdf#/);
		if (pdfMatch) {
			const filename = pdfMatch[1];
			// 解析文件名格式：作者 等 - 年份 - 标题
			const parts = filename.split(' - ');
			if (parts.length >= 3) {
				return {
					title: parts.slice(2).join(' - '),
					authors: parts[0],
					year: parts[1],
					source: filename + '.pdf'
				};
			}
		}
		
		return {
			title: '未知文献',
			authors: '未知作者',
			year: new Date().getFullYear().toString(),
			source: '未知来源'
		};
	}

	async extractResearchAnnotations(content: string, file: TFile): Promise<{annotations: AnnotationData[], needsUpdate: boolean, updatedContent: string}> {
		const annotations: AnnotationData[] = [];
		const lines = content.split('\n');
		let needsUpdate = false;
		let lineIndex = 0;

		while (lineIndex < lines.length) {
			const line = lines[lineIndex];
			
			// 检测科研批注开始标记
			if (line.match(/^>\s*\[!PDF\|\]/)) {
				const annotation = this.parseResearchAnnotation(lines, lineIndex);
				if (annotation) {
					// 检查是否已有时间戳和ID
					if (!annotation.annotationId || !annotation.createdDate) {
						// 生成时间戳和ID
						const now = new Date();
						const dateStr = now.toISOString().split('T')[0];
						const timeStr = now.toTimeString().split(' ')[0].replace(/:/g, '');
						const randomId = Math.random().toString(36).substr(2, 6);
						
						annotation.createdDate = dateStr;
						annotation.annotationId = `research-${timeStr}-${randomId}`;
						
						// 在批注末尾添加时间戳和ID
						const endLineIndex = this.findResearchAnnotationEnd(lines, lineIndex);
						if (endLineIndex < lines.length) {
							lines[endLineIndex] = lines[endLineIndex] + `\n— 创建于 [[${dateStr}]] ^${annotation.annotationId}`;
							needsUpdate = true;
						}
					}
					
					annotations.push(annotation);
				}
				
				// 跳到下一个批注
				lineIndex = this.findResearchAnnotationEnd(lines, lineIndex) + 1;
			} else {
				lineIndex++;
			}
		}

		return {
			annotations,
			needsUpdate,
			updatedContent: lines.join('\n')
		};
	}

	parseResearchAnnotation(lines: string[], startIndex: number): AnnotationData | null {
		let content = '';
		let pdfLink = '';
		let pageNumber = '';
		let annotationId = '';
		let createdDate = '';
		
		// 提取PDF链接信息
		const linkMatch = lines[startIndex].match(/\[\[(.+?)\]\]/);
		if (linkMatch) {
			pdfLink = linkMatch[1];
			const pageMatch = pdfLink.match(/page=(\d+)/);
			if (pageMatch) {
				pageNumber = pageMatch[1];
			}
		}
		
		// 提取批注内容
		let i = startIndex + 1;
		while (i < lines.length) {
			const line = lines[i];
			
			// 检查是否有时间戳和ID
			const metaMatch = line.match(/—\s*创建于\s*\[\[(.+?)\]\]\s*\^(.+?)$/);
			if (metaMatch) {
				createdDate = metaMatch[1];
				annotationId = metaMatch[2];
				break;
			}
			
			// 提取引用内容
			if (line.startsWith('> >')) {
				content += line.replace(/^>\s*>\s*/, '') + '\n';
			}
			
			// 如果遇到新的批注或空行组，停止
			if (line.match(/^>\s*\[!PDF\|\]/) || (line.trim() === '' && i > startIndex + 1)) {
				break;
			}
			
			i++;
		}
		
		if (!content.trim()) {
			return null;
		}

		// 生成章节信息（基于页码）
		const chapter = pageNumber ? `第${pageNumber}页` : '未知页码';

		return {
			content: content.trim(),
			chapter,
			createdDate,
			annotationId,
			lineNumber: startIndex,
			type: 'research'
		} as AnnotationData;
	}

	findResearchAnnotationEnd(lines: string[], startIndex: number): number {
		let i = startIndex + 1;
		while (i < lines.length) {
			const line = lines[i];
			
			// 如果遇到下一个PDF批注，结束
			if (line.match(/^>\s*\[!PDF\|\]/)) {
				return i - 1;
			}
			
			// 如果是连续的空行，可能是批注结束
			if (line.trim() === '' && i + 1 < lines.length && lines[i + 1].trim() === '') {
				return i;
			}
			
			i++;
		}
		return lines.length - 1;
	}

	extractAnnotations(content: string): AnnotationData[] {
		const annotations: AnnotationData[] = [];
		const lines = content.split('\n');
		let currentChapter = '';

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];

			// 检测章节标题
			const chapterMatch = line.match(/^###\s*(.+?)$/);
			if (chapterMatch) {
				currentChapter = chapterMatch[1].trim();
				continue;
			}

			// 检测批注开始
			if (line.match(/^>\s*\[!quote\|notitle\]/)) {
				const annotation = this.parseAnnotation(lines, i, currentChapter);
				if (annotation) {
					annotations.push(annotation);
				}
			}
		}

		return annotations;
	}

	parseAnnotation(lines: string[], startIndex: number, chapter: string): AnnotationData | null {
		let content = '';
		let createdDate = '';
		let annotationId = '';
		let i = startIndex + 1;

		// 提取批注内容
		while (i < lines.length && lines[i].startsWith('>')) {
			const contentLine = lines[i].replace(/^>\s*/, '');
			if (contentLine.trim()) {
				content += contentLine + '\n';
			}
			i++;
		}

		// 查找元数据行
		if (i < lines.length) {
			const metaLine = lines[i];
			const dateMatch = metaLine.match(/创建于\s*\[\[(.+?)\]\]/);
			const idMatch = metaLine.match(/\^(.+?)$/);

			if (dateMatch) createdDate = dateMatch[1];
			if (idMatch) annotationId = idMatch[1];
		}

		if (!content.trim() || !annotationId) {
			return null;
		}

		return {
			content: content.trim(),
			chapter: chapter || '未分类',
			createdDate,
			annotationId,
			lineNumber: startIndex,
			type: 'weread'
		};
	}

	generateFileName(bookInfo: BookInfo | ResearchPaperInfo, annotation: AnnotationData, sequence: number): string {
		const safeTitle = bookInfo.title.replace(/[<>:"/\\|?*]/g, '');
		const safeChapter = annotation.chapter.replace(/[<>:"/\\|?*]/g, '');
		const sequenceStr = sequence.toString().padStart(3, '0');

		// 根据批注类型调整文件名格式
		if (annotation.type === 'research') {
			const researchInfo = bookInfo as ResearchPaperInfo;
			return `${researchInfo.authors}-${researchInfo.year}-${safeTitle}-${safeChapter}-${sequenceStr}.md`;
		} else {
			return `${safeTitle}-${safeChapter}-${sequenceStr}.md`;
		}
	}

	generateNoteContent(bookInfo: BookInfo | ResearchPaperInfo, annotation: AnnotationData, sourceFile: TFile): string {
		const frontmatterLines = ['---'];
		
		if (annotation.type === 'research') {
			const researchInfo = bookInfo as ResearchPaperInfo;
			frontmatterLines.push(
				`title: "${researchInfo.title}"`,
				`authors: "${researchInfo.authors}"`,
				`year: "${researchInfo.year}"`,
				`page: "${annotation.chapter}"`,
				`created: "${annotation.createdDate}"`,
				`annotation-id: "${annotation.annotationId}"`,
				`type: "research"`
			);
		} else {
			const bookDetails = bookInfo as BookInfo;
			frontmatterLines.push(
				`source: "${bookDetails.title}"`,
				`author: "${bookDetails.author}"`,
				`chapter: "${annotation.chapter}"`,
				`created: "${annotation.createdDate}"`,
				`annotation-id: "${annotation.annotationId}"`,
				`type: "weread"`
			);
		}

		// 添加review标签（如果设置启用）
		if (this.settings.addReviewTag) {
			frontmatterLines.push('tags: ["review"]');
		}

		frontmatterLines.push('---', '');
		const frontmatter = frontmatterLines.join('\n');
		
		const quoteBlock = [
			annotation.type === 'research' ? '> [!quote] 文献批注' : '> [!quote] 原文批注',
			`> ${annotation.content.replace(/\n/g, '\n> ')}`,
			''
		].join('\n');

		const reflectionSection = [
			'## 反思和连接',
			'',
			'<!-- 在此处添加您的思考和连接 -->',
			''
		].join('\n');

		const backlink = this.settings.createBacklinks ? 
			`---\n*来源：[[${sourceFile.basename}]]*\n` : '';

		return frontmatter + quoteBlock + reflectionSection + backlink;
	}

	async createAnnotationFile(fileName: string, content: string, bookInfo: BookInfo | ResearchPaperInfo) {
		let outputPath: string;
		
		// 构建输出路径
		if (this.settings.createBookFolders) {
			// 创建以书名为名的子目录
			const safeBookTitle = bookInfo.title.replace(/[<>:"/\\|?*]/g, '');
			const bookFolder = this.settings.outputFolder ? 
				`${this.settings.outputFolder}/${safeBookTitle}` : 
				safeBookTitle;
			outputPath = `${bookFolder}/${fileName}`;
			
			// 确保书名文件夹存在
			const folder = this.app.vault.getAbstractFileByPath(bookFolder);
			if (!folder) {
				await this.app.vault.createFolder(bookFolder);
			}
		} else {
			// 原来的逻辑：直接放在输出文件夹中
			outputPath = this.settings.outputFolder ? 
				`${this.settings.outputFolder}/${fileName}` : 
				fileName;
				
			// 确保输出文件夹存在
			if (this.settings.outputFolder) {
				const folder = this.app.vault.getAbstractFileByPath(this.settings.outputFolder);
				if (!folder) {
					await this.app.vault.createFolder(this.settings.outputFolder);
				}
			}
		}

		// 检查文件是否已存在，如果存在则添加数字后缀
		let finalPath = outputPath;
		let counter = 1;
		while (await this.app.vault.adapter.exists(finalPath)) {
			const baseName = fileName.replace('.md', '');
			const dirPath = finalPath.substring(0, finalPath.lastIndexOf('/') + 1);
			finalPath = `${dirPath}${baseName}-${counter}.md`;
			counter++;
		}

		await this.app.vault.create(finalPath, content);
	}

	async clearProcessedRecords() {
		this.processedRecord = {};
		await this.saveProcessedRecord();
		new Notice('处理记录已清空，下次运行将重新拆分所有批注');
	}
}

class FolderSelectionModal extends Modal {
	onSubmit: (folderPath: string) => void;
	folderPath: string = '';

	constructor(app: App, onSubmit: (folderPath: string) => void) {
		super(app);
		this.onSubmit = onSubmit;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: '选择要处理的文件夹' });

		new Setting(contentEl)
			.setName('文件夹路径')
			.setDesc('输入要批量处理的文件夹路径')
			.addText(text => text
				.setPlaceholder('例如: 微信读书/批注文件')
				.setValue(this.folderPath)
				.onChange(value => this.folderPath = value));

		new Setting(contentEl)
			.addButton(btn => btn
				.setButtonText('确定')
				.setCta()
				.onClick(() => {
					if (this.folderPath.trim()) {
						this.onSubmit(this.folderPath.trim());
						this.close();
					} else {
						new Notice('请输入文件夹路径');
					}
				}))
			.addButton(btn => btn
				.setButtonText('取消')
				.onClick(() => this.close()));
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}

class AnnotationSplitterSettingTab extends PluginSettingTab {
	plugin: AnnotationSplitterPlugin;

	constructor(app: App, plugin: AnnotationSplitterPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl('h2', { text: '批注拆分器设置' });

		new Setting(containerEl)
			.setName('输出文件夹')
			.setDesc('拆分后的批注文件保存位置（空白表示保存到根目录）')
			.addText(text => text
				.setPlaceholder('例如: 拆分后批注')
				.setValue(this.plugin.settings.outputFolder)
				.onChange(async (value) => {
					this.plugin.settings.outputFolder = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('按书名创建子目录')
			.setDesc('是否为每本书创建单独的子目录来存放批注文件，便于管理和分类')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.createBookFolders)
				.onChange(async (value) => {
					this.plugin.settings.createBookFolders = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('包含章节信息')
			.setDesc('是否在生成的批注文件中包含章节信息')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.includeChapter)
				.onChange(async (value) => {
					this.plugin.settings.includeChapter = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('创建反向链接')
			.setDesc('是否在拆分后的文件中创建指向原文件的反向链接')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.createBacklinks)
				.onChange(async (value) => {
					this.plugin.settings.createBacklinks = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('添加review标签')
			.setDesc('是否在拆分后的文件中自动添加"review"标签，便于排程插件识别')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.addReviewTag)
				.onChange(async (value) => {
					this.plugin.settings.addReviewTag = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('批注类型')
			.setDesc('选择要处理的批注类型（自动检测会根据文件内容自动判断）')
			.addDropdown(dropdown => dropdown
				.addOption('auto', '自动检测')
				.addOption('weread', '微信读书批注')
				.addOption('research', '科研文献批注')
				.setValue(this.plugin.settings.annotationType)
				.onChange(async (value) => {
					this.plugin.settings.annotationType = value as 'auto' | 'weread' | 'research';
					await this.plugin.saveSettings();
				}));

		containerEl.createEl('h3', { text: '使用说明' });
		
		const usageDiv = containerEl.createDiv();
		usageDiv.innerHTML = `
			<p><strong>使用方式：</strong></p>
			<ul>
				<li><strong>侧边栏图标</strong>：点击侧边栏的文本图标快速拆分当前文件</li>
				<li><strong>拆分当前文件的批注</strong>：处理当前打开的文件</li>
				<li><strong>批量拆分文件夹中的批注</strong>：处理指定文件夹中的所有.md文件</li>
				<li><strong>清理处理记录</strong>：清空已处理记录，下次将重新拆分所有批注</li>
			</ul>
			<p><strong>支持的批注类型：</strong></p>
			<ul>
				<li><strong>微信读书批注</strong>：使用 > [!quote|notitle] 格式的批注</li>
				<li><strong>科研文献批注</strong>：使用 > [!PDF|] 格式的PDF批注</li>
				<li><strong>自动检测</strong>：根据文件内容自动判断批注类型</li>
			</ul>
			<p><strong>文件组织方式：</strong></p>
			<ul>
				<li><strong>按书名分类</strong>：启用"按书名创建子目录"后，每本书的批注会保存在以书名命名的单独目录中</li>
				<li><strong>统一存放</strong>：禁用时所有批注文件会直接保存在指定的输出文件夹中</li>
				<li><strong>自动创建目录</strong>：插件会自动创建必要的文件夹，无需手动创建</li>
			</ul>
			<p><strong>生成的文件格式：</strong></p>
			<ul>
				<li>自动添加"review"标签，便于排程插件识别</li>
				<li>移除标题，保持简洁的批注格式</li>
				<li>包含反思和连接部分供进一步处理</li>
				<li>科研批注会自动添加时间戳和唯一ID</li>
			</ul>
			<p><strong>注意事项：</strong></p>
			<ul>
				<li>插件会自动记录已处理的批注，避免重复拆分</li>
				<li>每次运行只会处理新增的批注</li>
				<li>科研批注文件可以被修改（会自动添加时间戳和ID）</li>
				<li>支持增量更新，适配各种批注插件的覆盖机制</li>
				<li>书名中的特殊字符会被自动清理，确保文件夹名称符合系统要求</li>
			</ul>
		`;
	}
}
